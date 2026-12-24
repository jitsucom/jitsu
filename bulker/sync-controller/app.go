package main

import (
	"context"
	"fmt"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jitsucom/bulker/jitsubase/appbase"
	"github.com/jitsucom/bulker/jitsubase/logging"
	"github.com/jitsucom/bulker/jitsubase/pg"
	"github.com/jitsucom/bulker/jitsubase/safego"
	"net/http"
	"time"
)

type Context struct {
	config            *Config
	dbpool            *pgxpool.Pool
	jobRunner         *JobRunner
	taskManager       *TaskManager
	syncsRepo         appbase.Repository[SyncsData]
	cronController    *CronJobController
	reverseRepo       appbase.Repository[SyncsData]
	reverseController *CronJobController
	server            *http.Server
}

func (a *Context) InitContext(settings *appbase.AppSettings) error {
	var err error
	a.config = &Config{}
	err = appbase.InitAppConfig(a.config, settings)
	if err != nil {
		return err
	}
	for _, warning := range a.config.connectorPolicyWarnings() {
		logging.Warnf("[connector-policy] %s", warning)
	}
	a.dbpool, err = pg.NewPGPool(a.config.DatabaseURL)
	if err != nil {
		return fmt.Errorf("Unable to create postgres connection pool: %v\n", err)
	}
	//err = InitDBSchema(a.dbpool)
	//if err != nil {
	//	return err
	//}
	a.jobRunner, err = NewJobRunner(a)
	if err != nil {
		return err
	}
	a.taskManager, err = NewTaskManager(a)
	if err != nil {
		return err
	}

	// Optional: poll the console syncs export. When unset, syncctl runs in
	// the legacy reactive-only mode (no CronJob management).
	if a.config.RepositoryBaseURL != "" {
		a.syncsRepo = NewSyncsRepository(
			a.config.RepositoryBaseURL,
			a.config.RepositoryAuthToken,
			a.config.RepositoryRefreshPeriodSec,
			a.config.RepositoryCacheDir,
		)
		a.cronController = NewCronJobController(a)
		a.cronController.Start()
		if a.config.ReverseEnabled {
			a.reverseRepo = NewReverseSyncsRepository(a.config.RepositoryBaseURL, a.config.RepositoryAuthToken, a.config.RepositoryRefreshPeriodSec, a.config.RepositoryCacheDir)
			a.reverseController = NewReverseCronJobController(a)
			a.reverseController.Start()
			// Publish the repository before starting its reader goroutine.
			safego.RunWithRestart(a.taskManager.runReverseRecoveryScheduler)
		}
	}

	router := NewRouter(a)
	a.server = &http.Server{
		Addr:              fmt.Sprintf("0.0.0.0:%d", a.config.HTTPPort),
		Handler:           router.Engine(),
		ReadTimeout:       time.Second * 60,
		ReadHeaderTimeout: time.Second * 60,
		IdleTimeout:       time.Second * 65,
	}
	return nil
}

func (a *Context) Cleanup() error {
	if a.reverseController != nil {
		_ = a.reverseController.Close()
	}
	if a.reverseRepo != nil {
		_ = a.reverseRepo.Close()
	}
	if a.cronController != nil {
		_ = a.cronController.Close()
	}
	a.taskManager.Close()
	a.jobRunner.Close()
	if a.syncsRepo != nil {
		_ = a.syncsRepo.Close()
	}
	a.dbpool.Close()
	return nil
}

func (a *Context) ShutdownSignal() error {
	_ = a.server.Shutdown(context.Background())
	return nil
}

func (a *Context) Server() *http.Server {
	return a.server
}

func (a *Context) Config() *Config {
	return a.config
}
