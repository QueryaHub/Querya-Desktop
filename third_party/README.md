# Vendored packages

## `mysql_client`

Patched `mysql_client` 0.0.27:

- optional `SecurityContext` for client TLS certificates (see
  `dependency_overrides` in `pubspec.yaml`).
- RSA public-key exchange for `caching_sha2_password` full authentication
  over plaintext connections (see
  `third_party/mysql_client/lib/src/mysql_client/rsa_exchange.dart`).

Known limitations:

- the extra-auth-data plugin gate in
  `third_party/mysql_client/lib/src/mysql_client/connection.dart` (~line 256)
  accepts only `caching_sha2_password`, so legacy `sha256_password` accounts
  do not authenticate over TLS or plaintext. This is a known limitation,
  pre-existing rather than a regression of #2405; `caching_sha2_password` has
  been the default auth plugin since MySQL 8.0. Supporting `sha256_password`
  would be a one-line fix to that gate if it is ever needed.