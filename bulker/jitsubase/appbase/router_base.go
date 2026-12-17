package appbase

import (
	"crypto/sha256"
	"crypto/sha512"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jitsucom/bulker/jitsubase/logging"
	"github.com/jitsucom/bulker/jitsubase/types"
	"github.com/jitsucom/bulker/jitsubase/utils"
	"github.com/jitsucom/bulker/jitsubase/uuid"
)

// checkAuthTokenFormat refuses a configured token that lacks its salt. A token like that is usually a raw secret put in the
// variable meant for hashes, so the error must not repeat it: it is logged before the process exits.
func checkAuthTokenFormat(authTokens []string) error {
	for i, authToken := range authTokens {
		if !strings.Contains(authToken, ".") {
			return fmt.Errorf("invalid auth token #%d (value not logged): it should be in the format ${salt}.${hash}, or the RAW_AUTH_TOKENS config variable must be used instead", i+1)
		}
	}
	return nil
}

const ContextLoggerName = "contextLogger"
const ContextDomain = "contextDomain"
const ContextMessageId = "contextMessageId"

var EmptyGif = []byte{
	0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00,
	0x80, 0x00, 0x00, 0x00, 0x00, 0x00, 0xFF, 0xFF, 0xFF, 0x21,
	0xF9, 0x04, 0x01, 0x00, 0x00, 0x00, 0x00, 0x2C, 0x00, 0x00,
	0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44,
	0x01, 0x00, 0x3B,
}

var IsHexRegex = regexp.MustCompile(`^[a-fA-F0-9]+$`)

var repeatedErrors = sync.Map{}

func init() {
	ticker := time.NewTicker(5 * time.Minute)
	go func() {
		for range ticker.C {
			repeatedErrors.Range(func(key, value interface{}) bool {
				ptr := value.(*int)
				logging.Errorf("[REPEATED:%d] %s", *ptr, key)
				return true
			})
			repeatedErrors.Clear()
		}
	}()
}

type Router struct {
	Service
	engine        *gin.Engine
	authTokens    []string
	rawAuthTokens []string
	// rawAuthTokenDigests are the digests of rawAuthTokens, computed once so that a request does not hash the configured tokens
	rawAuthTokenDigests [][sha256.Size]byte
	tokenSecrets        []string
	noAuthPaths         types.Set[string]
	// no tokens and no AUTH_DISABLED: only the routes that need no authentication answer, the others get 401
	closedWithoutTokens bool
}

// tokenEntries splits a comma separated list of tokens and drops the entries that are empty or only blanks. A list such as "," or "t," has an entry that no
// request can match (the router rejects an empty bearer token), so the check at start and the router must both work with this list and not with the text.
func tokenEntries(list string) []string {
	var tokens []string
	for _, entry := range strings.Split(list, ",") {
		if strings.TrimSpace(entry) != "" {
			tokens = append(tokens, entry)
		}
	}
	return tokens
}

// checkAuthConfig returns an error when the HTTP interface would be open to everyone by accident: no auth tokens are
// configured and AUTH_DISABLED is not set. An empty token variable (a lost secret key, a typo in a variable name) used to
// switch authentication off silently.
func checkAuthConfig(config Config) error {
	if len(tokenEntries(config.AuthTokens)) == 0 && len(tokenEntries(config.RawAuthTokens)) == 0 && !config.AuthDisabled {
		return fmt.Errorf("no auth tokens provided: set AUTH_TOKENS or RAW_AUTH_TOKENS, or set AUTH_DISABLED=true to run without authentication (local development only)")
	}
	return nil
}

// beforeAuth middleware also runs when authentication rejects a request.
func NewRouterBase(config Config, noAuthPaths []string, beforeAuth ...gin.HandlerFunc) *Router {
	authTokens := tokenEntries(config.AuthTokens)
	rawAuthTokens := tokenEntries(config.RawAuthTokens)
	tokenSecrets := strings.Split(config.TokenSecrets, ",")
	base := NewServiceBase("router")
	closedWithoutTokens := false
	if len(authTokens) == 0 && len(rawAuthTokens) == 0 {
		if err := checkAuthConfig(config); err != nil {
			// InitAppConfig has refused the services that must not start like this. One that is here did choose to start: it stays closed, it does not open.
			closedWithoutTokens = true
			base.Errorf("⚠️ %s. Until tokens are set every route that needs authentication answers 401", err)
		} else {
			base.Warnf("⚠️ AUTH_DISABLED is set and no auth tokens are provided. All requests will be allowed")
		}
	}
	if err := checkAuthTokenFormat(authTokens); err != nil {
		base.Fatalf("%v", err)
	}

	router := &Router{
		Service:       base,
		authTokens:    authTokens,
		rawAuthTokens: rawAuthTokens,
		tokenSecrets:  tokenSecrets,
		noAuthPaths:   types.NewSet(noAuthPaths...),

		closedWithoutTokens: closedWithoutTokens,
	}
	for _, rawAuthToken := range rawAuthTokens {
		router.rawAuthTokenDigests = append(router.rawAuthTokenDigests, digestOf(rawAuthToken))
	}
	gin.SetMode(gin.ReleaseMode)
	engine := gin.New()
	engine.Use(gin.Recovery())
	engine.Use(beforeAuth...)
	engine.Use(router.authMiddleware)
	engine.RemoveExtraSlash = true
	router.engine = engine
	return router
}

// ClosedWithoutTokens is true when no auth tokens are configured and AUTH_DISABLED is not set: the routes that need authentication answer 401 to
// everyone, the ones in noAuthPaths work as usual.
func (r *Router) ClosedWithoutTokens() bool {
	return r.closedWithoutTokens
}

// Engine returns gin router
func (r *Router) Engine() *gin.Engine {
	return r.engine
}

func (r *Router) authMiddleware(c *gin.Context) {
	if len(r.authTokens) == 0 && len(r.rawAuthTokens) == 0 {
		if !r.closedWithoutTokens || r.noAuthPaths.Contains(c.FullPath()) {
			return
		}
		// no token can be valid when none is configured
		c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "Invalid token"})
		return
	}
	if r.noAuthPaths.Contains(c.FullPath()) {
		//no auth for this path
		return
	}
	authorizationHeader := c.GetHeader("Authorization")
	token := strings.TrimPrefix(authorizationHeader, "Bearer ")
	if token == "" {
		c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "Authorization header with Bearer token is required"})
		return
	}
	for _, authToken := range r.authTokens {
		hashedToken := strings.Split(authToken, ".")
		salt := hashedToken[0]
		hash := hashedToken[1]
		hex := IsHexRegex.MatchString(hash)
		for _, secret := range r.tokenSecrets {
			if hex {
				if SecureEqual(HashTokenHex(token, salt, utils.Nvl(secret, DefaultSeed)), hash) {
					return
				}
			} else if SecureEqual(HashTokenBase64(token, salt, secret), hash) {
				//logging.Debugf("Token %s is valid", token)
				return
			}
		}
	}
	if len(r.rawAuthTokenDigests) > 0 {
		// the presented token is hashed once, the configured ones were hashed at start
		tokenDigest := digestOf(token)
		for i := range r.rawAuthTokenDigests {
			if constantTimeEquals(tokenDigest[:], r.rawAuthTokenDigests[i][:]) == 1 {
				return
			}
		}
	}
	c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "Invalid token"})
	return
}

func (r *Router) ResponseError(c *gin.Context, code int, errorType string, maskError bool, err error, sendResponse bool, logError bool, aggregateLogs bool) *RouterError {
	routerError := RouterError{ErrorType: errorType}
	if err != nil {
		if maskError {
			errorID := uuid.NewLettersNumbers()
			err = fmt.Errorf("error# %s: %s: %v", errorID, errorType, err)
			routerError.PublicError = errors.New("error# " + errorID + ": " + errorType)
		} else {
			err = fmt.Errorf("%s: %v", errorType, err)
			routerError.PublicError = err
		}
	} else {
		err = errors.New(errorType)
		routerError.PublicError = err
	}
	routerError.Error = err
	if logError || logging.IsDebugEnabled() {
		builder := strings.Builder{}
		loggerName := c.GetString(ContextLoggerName)
		if loggerName != "" {
			builder.WriteString("[" + loggerName + "]")
		}
		if !aggregateLogs {
			messageId := c.GetString(ContextMessageId)
			if messageId != "" {
				builder.WriteString("[messageId: " + messageId + "]")
			}
		}
		domain := c.GetString(ContextDomain)
		if domain != "" {
			builder.WriteString("[domain: " + domain + "]")
		}
		builder.WriteString(" " + fmt.Sprint(err))
		if logError {
			if aggregateLogs {
				e := r.NewError(builder.String())
				var newValue int
				val, _ := repeatedErrors.LoadOrStore(e.Error(), &newValue)
				ptr := val.(*int)
				*ptr++
			} else {
				r.Errorf(builder.String())
			}
		} else {
			r.Debugf(builder.String())
		}
	}
	if sendResponse {
		if c.FullPath() == "/api/px/:tp" {
			c.Header("X-Jitsu-Error", routerError.PublicError.Error())
			c.Data(http.StatusOK, "image/gif", EmptyGif)
		} else {
			c.JSON(code, gin.H{"error": routerError.PublicError.Error()})
		}
	}
	return &routerError
}

func (r *Router) ShouldCompress(req *http.Request) bool {
	if !strings.Contains(req.Header.Get("Accept-Encoding"), "gzip") ||
		strings.Contains(req.Header.Get("Connection"), "Upgrade") ||
		strings.Contains(req.Header.Get("Accept"), "text/event-stream") {
		return false
	}

	return true
}

// Deprecated: Use HashTokenHex. Not sure how we started to use base64 encoding for hash.
// But for compatibility with previous release we must keep it for a while
func HashTokenBase64(token string, salt string, secret string) string {
	//logging.Infof("Hashing token: %s. Salt: %s. Secret: %s", token, salt, secret)
	hash := sha512.New()
	hash.Write([]byte(token + salt + secret))
	return base64.RawStdEncoding.EncodeToString(hash.Sum(nil))
}

func HashTokenHex(token string, salt string, secret string) string {
	hash := sha512.New()
	hash.Write([]byte(token + salt + secret))
	res := hash.Sum(nil)
	return fmt.Sprintf("%x", res)
}

type RouterError struct {
	Error       error
	PublicError error
	ErrorType   string
}

// digestOf is the SHA-256 digest of a string. A variable so that a test can count how often a request hashes.
var digestOf = func(s string) [sha256.Size]byte { return sha256.Sum256([]byte(s)) }

// constantTimeEquals compares two byte slices of the same length in constant time. A variable so that a test can see that the
// token checks go through it.
var constantTimeEquals = subtle.ConstantTimeCompare

// SecureEqual reports whether two strings are equal, in a time that does not depend on how much of them matches. A compare
// with == stops at the first different byte, and the time it takes tells a caller how many leading bytes of a token were
// right. Both strings are hashed first: the digests have the same length whatever the strings are, so the length of a token
// does not show either.
func SecureEqual(a, b string) bool {
	da := digestOf(a)
	db := digestOf(b)
	return constantTimeEquals(da[:], db[:]) == 1
}
