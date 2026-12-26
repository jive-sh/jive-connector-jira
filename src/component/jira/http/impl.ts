import { Effect, Layer, Option, pipe } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { OAUTH_CLIENT_ID } from "../../../oauth-app";
import { JiraFailure, jiraFailed } from "../failure";
import { JiraHttp, type ApiRequest, type IJiraHttp, type JiraAnswer } from "./interface";

const TIMEOUT = "20 seconds";

export interface AtlassianAddresses {
  readonly api: string;
  readonly auth: string;
}

export const ATLASSIAN: AtlassianAddresses = { api: "https://api.atlassian.com", auth: "https://auth.atlassian.com" };

/** An address a token may be sent to: HTTPS, or this machine, where tests serve a fake. */
export const mayReceiveToken = (address: string): boolean => {
  if (!URL.canParse(address)) return false;
  const url = new URL(address);
  return url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1");
};

class JiraHttpImpl implements IJiraHttp {
  constructor(
    private readonly client: HttpClient.HttpClient,
    private readonly addresses: AtlassianAddresses,
  ) {}

  *read({ accessToken, path, query }: ApiRequest): Effect.fn.Return<JiraAnswer, JiraFailure> {
    return yield* this.send({
      request: pipe(
        HttpClientRequest.get(`${this.addresses.api}/${path.map(encodeURIComponent).join("/")}`),
        HttpClientRequest.setUrlParams(query),
        HttpClientRequest.bearerToken(accessToken),
      ),
      named: "a read",
    });
  }

  *oauthToken(form: Readonly<Record<string, string>>): Effect.fn.Return<JiraAnswer, JiraFailure> {
    return yield* this.send({ request: this.oauth("token", form), named: "the sign-in" });
  }

  *revoke(refreshToken: string, client: Readonly<Record<string, string>>): Effect.fn.Return<JiraAnswer, JiraFailure> {
    return yield* this.send({ request: this.oauth("revoke", { ...client, token: refreshToken }), named: "the end of the sign-in" });
  }

  private oauth(endpoint: "token" | "revoke", form: Readonly<Record<string, string>>): HttpClientRequest.HttpClientRequest {
    return pipe(
      HttpClientRequest.post(`${this.addresses.auth}/oauth/${endpoint}`),
      HttpClientRequest.bodyText(JSON.stringify({ client_id: OAUTH_CLIENT_ID, ...form }), "application/json"),
    );
  }

  private *send({
    request,
    named,
  }: {
    readonly request: HttpClientRequest.HttpClientRequest;
    readonly named: string;
  }): Effect.fn.Return<JiraAnswer, JiraFailure> {
    if (!mayReceiveToken(this.addresses.api) || !mayReceiveToken(this.addresses.auth)) {
      return yield* new JiraFailure({
        maybeCode: Option.some("insecureAddress"),
        message: "Atlassian's address isn't HTTPS, so nothing was sent",
        signInExpired: false,
      });
    }
    const exchange = Effect.gen({ self: this }, function* () {
      const response = yield* this.client.execute(pipe(request, HttpClientRequest.setHeaders({ accept: "application/json", "user-agent": "jive-connector" })));
      return { status: response.status, maybeRetryAfter: Option.fromUndefinedOr(response.headers["retry-after"]), text: yield* response.text };
    });
    return yield* pipe(
      exchange,
      Effect.timeout(TIMEOUT),
      // The cause is dropped: an HTTP client's error can print its request, headers included.
      Effect.mapError(() => jiraFailed(`Atlassian didn't answer ${named}`)),
    );
  }
}

export const jiraHttpLayer = (addresses: AtlassianAddresses): Layer.Layer<JiraHttp> =>
  pipe(
    Layer.effect(
      JiraHttp,
      Effect.map(HttpClient.HttpClient, (client) => new JiraHttpImpl(client, addresses)),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" })),
  );
