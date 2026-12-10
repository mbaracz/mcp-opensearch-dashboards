# Logging in

How the server logs in to Dashboards, which accounts it can use, and what tenants and proxies
change. The [README](../README.md#when-to-use-it) says when the server fits at all.

## Accounts

The server needs an account whose password OpenSearch checks itself: an internal user, or a
directory account (LDAP, Active Directory). An identity that exists only at a single sign-on
provider cannot be used, as the server cannot log in there.

How people log in to Dashboards does not matter. The server finds out at every login which of
the two ways applies:

- Where Dashboards has a login form, the server logs in there and keeps the session cookie in
  memory, as a browser does. It logs in again when the session has expired.
- Where it has none, because people log in with SAML or OpenID Connect, every request carries the
  user name and the password in the `Authorization` header instead.

## Passwords

A password that OpenSearch rejects is not sent again until you correct it and restart the server.
A wrong password in the settings therefore fails once for each source and not with every tool
call. In a test with a directory, each start of the server came to one failed login, however many
calls followed.

- A locked account, or a directory that OpenSearch cannot reach, gets the same answer as a wrong
  password. Restart the server once that is sorted out.
- A login that fails for another reason, such as a cluster that Dashboards cannot reach, is tried
  again with the next call. Dashboards answers both with a 401, and the server tells them apart
  by the reason that comes with it. Where a proxy removes that reason, every 401 counts as a
  rejected password.
- A password that stops working while the server runs can be rejected several times: by the calls
  that are under way at that moment, and with a login form once more by the login that follows.
  In tests with sixteen such calls, a directory counted two or three failed logins, which locks
  an account where three are the limit.

## Tenants

Only the Global and the Private tenant can be used.

- Give the server an account of its own. OpenSearch can mix up the tenants of requests that one
  user makes side by side (seen on 1.3 and 2.18, not on 3.10). When the same account is used in
  the other tenant at the same moment, by a second source, another program or a person in a
  browser, now and then a list of index patterns comes from the wrong tenant.
- Where Dashboards has no login form and the Global tenant is used, OpenSearch can for the same
  reason refuse a request by mistake, also when the server has the account to itself. The server
  sends a refused request up to three times before it reports the refusal. Another session of the
  same account can be refused in the same way while the server is working.
- A tenant that is switched off is replaced by Dashboards with another one without a word, so do
  not point a source at one. `--check` lists the index patterns that the server gets. Where
  Dashboards has no login form, a list can now and then still come from a Private tenant that is
  switched off (seen on 1.3).
- The server checks at login whether Dashboards has multitenancy switched on. Restart the server
  after that setting is changed. Until it logs in again, a source in the Global tenant can read
  the tenant that Dashboards prefers or have its requests refused.

## Proxies

A proxy in front of Dashboards must pass on three headers:

- `Authorization` in the requests. Where Dashboards has no login form, it carries the user name
  and the password.
- `securitytenant` in the requests. It names the tenant. Without it, a source reads the tenant
  that Dashboards prefers where there is no login form, and a source in the Private tenant can
  get a list of index patterns from the wrong tenant when calls are made side by side.
- `osd-name` in the answers. By it the server tells that Dashboards has no login form or no
  multitenancy, and without it the login fails there.

A proxy that does the login itself, such as oauth2-proxy, lets no request through without its own
session, and the server cannot get one. It works where the proxy lets the paths `/auth/login` and
`/api/` through to Dashboards, which checks the password there itself.

## Tested with

The latest patch of every minor release from 1.0 to 3.10 runs through `test/compat.ts`, see the
[README](../README.md#setup). These set-ups were tried by hand:

- On 1.3, 2.18 and 3.10: a Dashboards that sends people to Keycloak (SAML and OpenID Connect), an
  LDAP account, and an account in a Samba domain, which stands in for Active Directory.
- On 2.18: a cluster that also offers Kerberos, nginx in front with TLS and under a path, and an
  oauth2-proxy that lets the two paths through.
