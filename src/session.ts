import { Agent, EnvHttpProxyAgent, fetch, type Dispatcher, type Response } from 'undici';
import type { Source } from './config.ts';
import { DashboardsError, NotFoundError } from './errors.ts';

const LOGIN_PATH = '/auth/login';
const ACCOUNT_PATH = '/api/v1/auth/authinfo';
const TENANCY_PATH = '/api/v1/multitenancy/info';
const TENANT_PATH = '/api/v1/multitenancy/tenant';

// To select the global tenant, it is named in the query too. Without that, Dashboards runs
// this very request in the tenant it prefers, and the cluster can hand that tenant to
// another session of the user.
const GLOBAL_TENANT_PATH = `${TENANT_PATH}?security_tenant=global`;

// The names that the security plugin of Dashboards takes in the securitytenant header.
const PRIVATE_TENANT = '__user__';
const GLOBAL_TENANT = 'global';

// What a password that OpenSearch rejected comes to in Dashboards, and what Dashboards
// says in the body of a 401 when it gives no reason there.
const REJECTED = 'Authentication Exception';
const NO_REASON = 'Unauthorized';

// What a server puts into the WWW-Authenticate header to ask for a login.
// The login form of Dashboards uses that header for the reason of a failed login instead.
const CHALLENGE = /^(basic|bearer|digest|negotiate|ntlm)\b|\brealm=/i;

const NOT_DASHBOARDS = ' Is this OpenSearch Dashboards with the security plugin?';
const PROXY_HINT = ' A proxy in front of Dashboards must pass the osd-name header on.';
const PATH_HINT = ' Check the path in the url of the source.';

// OpenSearch can mix up the tenants of two requests of one user that run side by side.
// A request that names the global tenant in its header is then refused, although nothing
// is wrong with it, and is sent again.
const TRIES_WITH_NAMED_GLOBAL_TENANT = 3;

/**
 * HTTPS_PROXY, HTTP_PROXY and NO_PROXY are honoured when set. undici's fetch ignores them
 * on its own, and in many companies Dashboards is only reachable through a proxy.
 */
function chooseDispatcher(source: Source, env: NodeJS.ProcessEnv): Dispatcher {
  const tls = source.allow_self_signed ? { rejectUnauthorized: false } : undefined;

  const httpProxy = env.HTTP_PROXY || env.http_proxy;
  const httpsProxy = env.HTTPS_PROXY || env.https_proxy;

  if (httpProxy || httpsProxy) {
    return new EnvHttpProxyAgent({
      ...(httpProxy ? { httpProxy } : {}),
      ...(httpsProxy ? { httpsProxy } : {}),
      noProxy: env.NO_PROXY || env.no_proxy || '',
      ...(tls ? { requestTls: tls, connect: tls } : {}),
    });
  }

  // Not the agent that all of Node shares: closing a session must close its connections.
  // Dashboards can ask to keep them open for two minutes, long enough to outlive it.
  return new Agent(tls ? { connect: tls } : {});
}

export type Call = {
  method: 'GET' | 'POST';
  body?: string;
  contentType?: string;
  signal?: AbortSignal;
  /** Message for a 404, where it means that the thing asked for does not exist. */
  notFound?: string;
};

function jsonPost(body: unknown): Call {
  return {
    method: 'POST',
    body: JSON.stringify(body),
    contentType: 'application/json',
  };
}

/** What every request brings instead of a cookie where Dashboards has no login form. */
type Header = {
  authorization: string;
  password: string;
  /** Whether the requests also name the global tenant. */
  namesGlobalTenant: boolean;
};

/**
 * One user's dealings with a Dashboards instance.
 *
 * Where Dashboards has a login form, the session logs in there, keeps the cookie as a
 * browser does and logs in again when it has expired. Where people log in with SAML or
 * OpenID Connect there is no form, but Dashboards still takes a user name and a password
 * in the Authorization header of any request. There they go with every request: with
 * OpenID Connect, Dashboards does not take back the cookie that it sets for such a request.
 */
export class Session {
  readonly #source: Source;
  readonly #env: NodeJS.ProcessEnv;
  readonly #dispatcher: Dispatcher;

  readonly #cookies = new Map<string, string>();
  /** Set by a login where there is no login form. */
  #header: Header | undefined;
  /** Whether the requests name the private tenant, see #canNamePrivateTenant. */
  #namesPrivateTenant = true;

  #login: Promise<void> | undefined;
  #rejectedPassword: string | undefined;

  constructor(source: Source, env: NodeJS.ProcessEnv) {
    this.#source = source;
    this.#env = env;

    this.#dispatcher = chooseDispatcher(source, env);
  }

  /**
   * Closes the connections at once. Waiting for a request that is under way, such as a
   * login, would keep the server from stopping for as long as the timeout.
   */
  close(): Promise<void> {
    return this.#dispatcher.destroy();
  }

  /**
   * Sends a request as the logged-in user and returns the JSON answer.
   */
  async request(what: string, path: string, call: Call): Promise<unknown> {
    const { user } = this.#source;

    for (let attempt = 1; ; attempt++) {
      const login = (this.#login ??= this.#logIn());

      try {
        await login;
      } catch (e) {
        this.#forget(login);
        throw e;
      }

      // Kept, as another login can have changed it by the time the answer is here.
      const header = this.#header;
      const res = await this.#send(path, call, header);

      // A Dashboards without multitenancy answers 500 where the cluster rejects what the
      // session logged in with, such as a password that was changed since. A new login tells.
      if (!header && res.status === 500 && attempt < 2) {
        await res.body?.cancel();
        this.#forget(login);
        continue;
      }

      const isRefusal = res.status === 401 || res.status === 403;
      if (!isRefusal) {
        return this.#read(what, res, call);
      }

      const refusal = await describeFailure(res);

      if (!header) {
        // With a cookie, both can mean that the session has expired. A new login tells.
        this.#forget(login);
        if (attempt < 2) {
          continue;
        }

        throw new DashboardsError(
          `${what} failed: ${refusal.text}. Logging in again did not help, ` +
            `so user '${user}' probably lacks the permission.`,
        );
      }

      if (res.status === 401) {
        this.#forget(login);
        throw refusal.rejectsPassword
          ? this.#wrongPassword(header.password, res)
          : new DashboardsError(`${what} failed: ${refusal.text}`);
      }

      if (header.namesGlobalTenant && attempt < TRIES_WITH_NAMED_GLOBAL_TENANT) {
        continue;
      }

      throw new DashboardsError(
        `${what} failed: ${refusal.text}, so user '${user}' probably lacks the permission.`,
      );
    }
  }

  async #read(what: string, res: Response, call: Call): Promise<unknown> {
    const { url, timeout_ms } = this.#source;

    if (res.status === 404 && call.notFound) {
      await res.body?.cancel();
      throw new NotFoundError(call.notFound);
    }

    if (!res.ok) {
      const failure = await describeFailure(res);
      throw new DashboardsError(`${what} failed: ${failure.text}`);
    }

    try {
      return await res.json();
    } catch (e) {
      // The body can still be cut off by the caller or by the timeout.
      if (call.signal?.aborted) {
        throw e;
      }
      if ((e as Error).name === 'TimeoutError') {
        throw new DashboardsError(`${url} did not answer within ${timeout_ms} ms.`);
      }

      throw new DashboardsError(`${what} failed: ${url} did not answer with JSON.`);
    }
  }

  #forget(login: Promise<void>): void {
    if (this.#login === login) {
      this.#login = undefined;
    }
  }

  async #logIn(): Promise<void> {
    const { user, tenant } = this.#source;
    const password = this.#passwordToTry();

    this.#cookies.clear();
    this.#header = undefined;
    this.#namesPrivateTenant = true;

    // The form is tried at every login, as Dashboards can get one while the server runs.
    const form = await this.#send(LOGIN_PATH, jsonPost({ username: user, password }), undefined);

    if (isUnknownRoute(form)) {
      await form.body?.cancel();
      this.#header = await this.#logInWithoutForm(password);
      return;
    }

    await this.#accept(form, password);

    if (tenant === 'private') {
      this.#namesPrivateTenant = await this.#canNamePrivateTenant();
    }

    await this.#selectTenant();
  }

  /**
   * The password to log in with. Throws when there is none or it was rejected before.
   */
  #passwordToTry(): string {
    const { name, password_env } = this.#source;

    const password = this.#env[password_env];
    if (!password) {
      throw new DashboardsError(
        `Source '${name}': set the password in the environment variable ${password_env}.`,
      );
    }

    // A client that cannot resolve ${VAR} passes the text on. Sent as a password, it would
    // fail a login on every start.
    if (/^\$\{.*}$/.test(password)) {
      throw new DashboardsError(
        `Source '${name}': ${password_env} holds an unresolved placeholder, not a password. ` +
          'Set the variable it refers to and restart your MCP client.',
      );
    }

    if (password === this.#rejectedPassword) {
      throw new DashboardsError(
        `Source '${name}': the password was rejected before and is not sent again. ` +
          'Correct it and restart the server.',
      );
    }

    return password;
  }

  /**
   * Throws unless Dashboards took a request that brought the password.
   */
  async #accept(res: Response, password: string): Promise<void> {
    const { name } = this.#source;

    if (res.ok) {
      await res.body?.cancel();
      return;
    }

    const failure = await describeFailure(res);

    // A 403 can be a block that passes, and a 401 can name another reason, such as an outage.
    if (failure.rejectsPassword) {
      throw this.#wrongPassword(password, res);
    }

    // With its name in the 404, Dashboards itself does not know the path that was asked for.
    const hint = NOT_DASHBOARDS + (res.headers.has('osd-name') ? PATH_HINT : PROXY_HINT);

    throw new DashboardsError(
      `Source '${name}': login failed: ${failure.text}${res.status === 404 ? hint : ''}`,
    );
  }

  /**
   * Holds the password back from now on and returns the error that says why.
   */
  #wrongPassword(password: string, res: Response): DashboardsError {
    const { name } = this.#source;

    // Sent again with every tool call, a wrong password could lock the account.
    this.#rejectedPassword = password;

    // Dashboards puts its name into every answer. Without it, the refusal can come from a
    // proxy that wants a login of its own, whatever the password is.
    if (!res.headers.has('osd-name')) {
      return new DashboardsError(
        `Source '${name}': the login was refused, but the answer lacks the osd-name header of ` +
          'Dashboards. Either a proxy in front of Dashboards asks for a login of its own, ' +
          'which is not supported, or the proxy removes that header and the user name or ' +
          'password is wrong.',
      );
    }

    return new DashboardsError(
      `Source '${name}': wrong user name or password. The password must be one that ` +
        'OpenSearch checks itself, as for an internal user or a directory account. ' +
        'A single sign-on login does not work.',
    );
  }

  /**
   * Whether a session with a cookie also names the private tenant with every request, see
   * #headers. It does where the cluster says that Dashboards asked it for that tenant when a
   * request named it. Where the tenant is switched off or the aggregation view is switched
   * on, Dashboards turns the name into another tenant or answers 500 to it. There the name
   * would bring about the mix-up that it is meant to prevent, so the session goes by what it
   * selected. It also does when the request fails in any other way: it must not fail a login.
   */
  async #canNamePrivateTenant(): Promise<boolean> {
    const account = await this.#send(ACCOUNT_PATH, { method: 'GET' }, undefined)
      .then((res) => res.text())
      .catch(() => '');

    return textIn(account, 'user_requested_tenant') === PRIVATE_TENANT;
  }

  /**
   * Selects the tenant in the session. Index patterns are stored per tenant, and left alone
   * Dashboards picks one itself.
   */
  async #selectTenant(): Promise<void> {
    const { name, user, tenant } = this.#source;

    const selected = await this.#send(
      tenant === 'global' ? GLOBAL_TENANT_PATH : TENANT_PATH,
      jsonPost({ tenant: tenant === 'global' ? '' : PRIVATE_TENANT, username: user }),
      undefined,
    );

    // Without the route, multitenancy is switched off in this Dashboards, so there is
    // nothing to select.
    if (!selected.ok && !isUnknownRoute(selected)) {
      const failure = await describeFailure(selected);
      const hint = selected.status === 404 ? PROXY_HINT : '';

      throw new DashboardsError(
        `Source '${name}': could not select the ${tenant} tenant: ${failure.text}${hint}`,
      );
    }

    await selected.body?.cancel();
  }

  /**
   * Without a form to post the password to, Dashboards still takes it in the Authorization
   * header of any request. Returns what the requests to come have to bring.
   */
  async #logInWithoutForm(password: string): Promise<Header> {
    const { user, tenant } = this.#source;

    const authorization = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
    // The global tenant is named from the first request on, or Dashboards picks one itself.
    const header = { authorization, password, namesGlobalTenant: tenant === 'global' };

    const account = await this.#send(ACCOUNT_PATH, { method: 'GET' }, header);
    await this.#accept(account, password);

    if (header.namesGlobalTenant) {
      const tenancy = await this.#send(TENANCY_PATH, { method: 'GET' }, header);

      // Without the route, multitenancy is switched off. Such a Dashboards hands the tenant
      // header to the cluster as it is, and the cluster knows no tenant called "global".
      // Without the header it uses the global one.
      if (isUnknownRoute(tenancy)) {
        await tenancy.body?.cancel();
        header.namesGlobalTenant = false;
      } else {
        await this.#accept(tenancy, password);
      }
    }

    return header;
  }

  async #send(path: string, call: Call, header: Header | undefined): Promise<Response> {
    const { url, name, timeout_ms } = this.#source;

    const timeout = AbortSignal.timeout(timeout_ms);
    const signal = call.signal ? AbortSignal.any([call.signal, timeout]) : timeout;

    let res: Response;
    try {
      res = await fetch(url + path, {
        method: call.method,
        body: call.body ?? null,
        headers: this.#headers(call.contentType, header),
        // Followed redirects would drop Set-Cookie headers, and none is expected from the API.
        redirect: 'manual',
        signal,
        dispatcher: this.#dispatcher,
      });
    } catch (e) {
      const cancelledByCaller = call.signal?.aborted;
      if (cancelledByCaller) {
        throw e;
      }

      if (timeout.aborted) {
        throw new DashboardsError(`${url} did not answer within ${timeout_ms} ms.`);
      }

      throw new DashboardsError(`Could not reach ${url}: ${networkReason(e)}`);
    }

    // Only a session with a cookie keeps what Dashboards sets. A rejected answer clears
    // the cookie it was sent with. Arriving late, it would log out the session that
    // another call has opened in the meantime.
    const isRejection = res.status === 401 || res.status === 403;
    if (!header && !isRejection) {
      this.#rememberCookies(res);
    }

    const isRedirect = res.status >= 300 && res.status < 400;
    if (isRedirect) {
      await res.body?.cancel();

      const target = res.headers.get('location') ?? 'another address';
      throw new DashboardsError(
        `${url} answered with a redirect to ${target}. Check the url of source '${name}'.`,
      );
    }

    return res;
  }

  #headers(contentType: string | undefined, header: Header | undefined): Record<string, string> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      // Dashboards rejects calls without its XSRF header.
      'osd-xsrf': 'true',
    };

    if (contentType) {
      headers['content-type'] = contentType;
    }

    if (header) {
      headers.authorization = header.authorization;
    } else if (this.#cookies.size > 0) {
      headers.cookie = [...this.#cookies].map(([key, value]) => `${key}=${value}`).join('; ');
    }

    // A session has selected its tenant, but Dashboards asks the cluster about the user
    // before it looks at the session. The cluster can hand the tenant of that question to a
    // request that runs side by side. With its name in the header the private tenant goes
    // with the question as well. The cluster knows that name too, while the global tenant
    // has a name for Dashboards only, which cannot stand next to a cookie.
    if (this.#source.tenant === 'private' && this.#namesPrivateTenant) {
      headers.securitytenant = PRIVATE_TENANT;
    } else if (header?.namesGlobalTenant) {
      headers.securitytenant = GLOBAL_TENANT;
    }

    return headers;
  }

  #rememberCookies(res: Response): void {
    for (const setCookie of res.headers.getSetCookie()) {
      const pair = setCookie.split(';', 1)[0] ?? '';
      const equals = pair.indexOf('=');
      if (equals < 1) {
        continue;
      }

      const key = pair.slice(0, equals).trim();
      const value = pair.slice(equals + 1).trim();

      if (value) {
        this.#cookies.set(key, value);
      } else {
        this.#cookies.delete(key);
      }
    }
  }
}

function networkReason(error: unknown): string {
  const cause = (error as { cause?: { message?: string; code?: string } }).cause;

  return cause?.message || cause?.code || (error as Error).message;
}

/**
 * Whether Dashboards itself says that it has no such route. It puts its name into every
 * answer, so a 404 without the name comes from something in front of it, such as a proxy.
 */
function isUnknownRoute(res: Response): boolean {
  return res.status === 404 && res.headers.has('osd-name');
}

type Failure = {
  /** The status and the reason that came with it, for an error message. */
  text: string;
  /**
   * Whether it is a 401 that leaves only the password to blame. When Dashboards could not
   * get the password checked, it names the reason. An answer without one counts against the
   * password: tried again and again, a wrong one could lock the account.
   */
  rejectsPassword: boolean;
};

async function describeFailure(res: Response): Promise<Failure> {
  // The timeout or the caller can cut the body off.
  const body = await res.text().catch(() => undefined);

  // The login form of Dashboards gives its reason in this header and none in the body.
  // A request that brought the password gets it in the message of the body.
  // A header that asks for a login, as a proxy can put into any 401, gives no reason.
  const wwwAuthenticate = res.headers.get('www-authenticate');
  const asksForLogin = wwwAuthenticate !== null && CHALLENGE.test(wwwAuthenticate);
  const reasonInHeader = asksForLogin ? null : wwwAuthenticate;

  const reason = reasonInHeader ?? textIn(body ?? '', 'message');
  const snippet = (reasonInHeader ?? body ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);

  // A body that did not arrive could have named a reason. Unless the header gave one, such
  // an answer does not count against the password.
  const reasonArrived = reasonInHeader !== null || body !== undefined;
  const blamesPassword = !reason || reason === NO_REASON || reason.includes(REJECTED);

  return {
    text: snippet ? `HTTP ${res.status} (${snippet})` : `HTTP ${res.status}`,
    rejectsPassword: res.status === 401 && reasonArrived && blamesPassword,
  };
}

/**
 * The text that a JSON body has in a field, if it has one.
 */
function textIn(body: string, field: string): string | undefined {
  try {
    const value = JSON.parse(body)[field];
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}
