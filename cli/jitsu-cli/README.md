# Jitsu CLI

## Extension tests

`jitsu-cli test` runs the extension's local Jest with the `ts-jest` preset.
Upgrading the CLI alone no longer changes the test runner. Older projects
that only declared `ts-jest` can use its installed Jest peer. If the peer is
missing, declare Jest in the project's devDependencies.

New extensions use Jest 30. To migrate an existing npm project, replace
removed aliases such as `toThrowError` and `toBeCalled` with `toThrow` and
`toHaveBeenCalled`. Update `jest`, `@types/jest`, `ts-jest` and `typescript`
together and copy the `overrides` from a fresh `jitsu-cli init` project into
your root package.json. Reinstall, run `npm ls glob` to check for older copies,
then run `npm test`. Projects still using Jest 29 should keep their matching
types until migration. Forcing glob 14 into Jest 29 breaks its glob 7 API.
