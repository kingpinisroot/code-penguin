import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";

import { authorizationUrl, createPkce, createState, discoverOAuth, exchangeOAuthCode,
  pollDeviceAuthorization, probeMcpAuthorization, refreshOAuthTokens, registerOAuthClient, startDeviceAuthorization,
  usesDeviceFlow, validAccessToken } from "../../src/mcp/oauth.ts";

async function mockAuthorizationServer(t) {
  const seen = { registration: undefined, token: [] };
  let origin = "";
  let challenge = "";
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, origin);
    const send = (status, body) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (url.pathname === "/mcp") {
      if (request.headers.authorization !== "Bearer access-1") {
        response.writeHead(401, { "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` });
        response.end();
      } else {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const input = JSON.parse(Buffer.concat(chunks).toString());
        send(200, { jsonrpc: "2.0", id: input.id, result: { protocolVersion: "2024-11-05", capabilities: {} } });
      }
      return;
    }
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      send(200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
      return;
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      send(200, { issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`, code_challenge_methods_supported: ["S256"] });
      return;
    }
    if (url.pathname === "/register") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      seen.registration = JSON.parse(Buffer.concat(chunks).toString());
      send(200, { client_id: "client-1", token_endpoint_auth_method: "none" });
      return;
    }
    if (url.pathname === "/token") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const form = new URLSearchParams(Buffer.concat(chunks).toString());
      seen.token.push(Object.fromEntries(form));
      if (form.get("grant_type") === "authorization_code") {
        assert.equal(form.get("code"), "code-1");
        assert.equal(form.get("client_id"), "client-1");
        assert.equal(form.get("redirect_uri"), "http://127.0.0.1:1234/oauth/callback");
        assert.equal(form.get("resource"), `${origin}/mcp`);
        const { createHash } = await import("node:crypto");
        assert.equal(createHash("sha256").update(form.get("code_verifier")).digest("base64url"), challenge);
        send(200, { access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600, token_type: "Bearer", scope: "read" });
      } else {
        assert.equal(form.get("grant_type"), "refresh_token");
        assert.equal(form.get("refresh_token"), "refresh-1");
        send(200, { access_token: "access-2", expires_in: 3600, token_type: "Bearer" });
      }
      return;
    }
    send(404, { error: "not found" });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { origin, seen, setChallenge: (value) => { challenge = value; } };
}

test("MCP OAuth discovers metadata, registers a PKCE client and refreshes tokens", async (t) => {
  const fixture = await mockAuthorizationServer(t);
  const probe = await probeMcpAuthorization(fetch, `${fixture.origin}/mcp`);
  assert.equal(probe.resource, `${fixture.origin}/mcp`);
  const metadata = await discoverOAuth(fetch, probe.metadataUrl);
  assert.equal(metadata.authorizationEndpoint, `${fixture.origin}/authorize`);
  assert.equal(metadata.tokenEndpoint, `${fixture.origin}/token`);
  assert.equal(metadata.registrationEndpoint, `${fixture.origin}/register`);

  const { verifier, challenge } = createPkce();
  fixture.setChallenge(challenge);
  assert.match(verifier, /^[A-Za-z0-9_-]{43,128}$/);
  const client = await registerOAuthClient(fetch, metadata, {
    redirectUri: "http://127.0.0.1:1234/oauth/callback", scope: "read",
  });
  assert.equal(client.clientId, "client-1");
  assert.deepEqual(fixture.seen.registration.redirect_uris, ["http://127.0.0.1:1234/oauth/callback"]);
  assert.equal(fixture.seen.registration.token_endpoint_auth_method, "none");

  const state = createState();
  assert.ok(state.length >= 32);
  const target = new URL(authorizationUrl(metadata, {
    clientId: client.clientId, redirectUri: "http://127.0.0.1:1234/oauth/callback",
    state, challenge, scope: "read", resource: probe.resource,
  }));
  assert.equal(target.searchParams.get("code_challenge_method"), "S256");
  assert.equal(target.searchParams.get("code_challenge"), challenge);
  assert.equal(target.searchParams.get("resource"), `${fixture.origin}/mcp`);
  assert.equal(target.searchParams.get("scope"), "read");
  assert.equal(target.searchParams.get("state"), state);

  const tokens = await exchangeOAuthCode(fetch, {
    metadata, code: "code-1", verifier, client,
    redirectUri: "http://127.0.0.1:1234/oauth/callback", resource: probe.resource, scope: "read",
  });
  assert.equal(tokens.accessToken, "access-1");
  assert.equal(tokens.refreshToken, "refresh-1");
  assert.equal(tokens.scope, "read");
  assert.equal(validAccessToken(tokens), "access-1");
  assert.equal(validAccessToken({ ...tokens, expiresAt: Date.now() - 1000 }), undefined);

  const refreshed = await refreshOAuthTokens(fetch, { ...tokens, expiresAt: Date.now() - 1000 });
  assert.equal(refreshed.accessToken, "access-2");
  assert.equal(refreshed.refreshToken, "refresh-1", "the old refresh token is retained when none is returned");
  assert.equal(fixture.seen.token.length, 2);
});

test("OAuth refuses insecure endpoints and non-loopback cleartext", async () => {
  await assert.rejects(probeMcpAuthorization(fetch, "http://example.com/mcp"), /HTTPS/);
  await assert.rejects(discoverOAuth(fetch, "http://example.com/.well-known/oauth-protected-resource"), /HTTPS/);
  await assert.rejects(registerOAuthClient(fetch, {
    authorizationEndpoint: "https://example.com/authorize", tokenEndpoint: "https://example.com/token",
    authorizationServer: "https://example.com",
  }, { redirectUri: "http://127.0.0.1:1/callback" }), /pre-registered client/);
});

/** A fetch that answers each listed URL with JSON and everything else with 404 (the MCP endpoint with a bare 401). */
function metadataFetch(documents, seen = []) {
  return async (url, options = {}) => {
    if (options.method === "POST") return new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
    seen.push(String(url));
    return documents[url] ? Response.json(documents[url]) : new Response("{}", { status: 404 });
  };
}

test("without a metadata header the endpoint's own well-known path is tried before the origin", async () => {
  const origin = "https://mcp.example.com";
  const scoped = `${origin}/.well-known/oauth-protected-resource/team/mcp`;
  const document = { resource: `${origin}/team/mcp`, authorization_servers: ["https://auth.example.com"] };
  assert.equal((await probeMcpAuthorization(metadataFetch({ [scoped]: document }), `${origin}/team/mcp`)).metadataUrl, scoped);
  const seen = [];
  assert.equal((await probeMcpAuthorization(metadataFetch({}, seen), `${origin}/team/mcp/`)).metadataUrl,
    `${origin}/.well-known/oauth-protected-resource`);
  assert.deepEqual(seen, [scoped]);
});

test("authorization servers with a path are discovered in the specified order", async () => {
  const resource = "https://mcp.example.com/.well-known/oauth-protected-resource";
  const endpoints = { authorization_endpoint: "https://auth.example.com/a", token_endpoint: "https://auth.example.com/t" };
  const seen = [];
  const metadata = await discoverOAuth(metadataFetch({
    [resource]: { authorization_servers: ["https://auth.example.com/tenant1"] },
    "https://auth.example.com/tenant1/.well-known/openid-configuration": endpoints,
  }, seen), resource);
  assert.equal(metadata.tokenEndpoint, endpoints.token_endpoint);
  assert.deepEqual(seen.slice(1), [
    "https://auth.example.com/.well-known/oauth-authorization-server/tenant1",
    "https://auth.example.com/.well-known/openid-configuration/tenant1",
    "https://auth.example.com/tenant1/.well-known/openid-configuration",
  ]);
});

const github = {
  authorizationEndpoint: "https://github.com/login/oauth/authorize",
  tokenEndpoint: "https://github.com/login/oauth/access_token",
  deviceAuthorizationEndpoint: "https://github.com/login/device/code",
  authorizationServer: "https://github.com/login/oauth",
};

test("GitHub without a client ID explains how to register one", async () => {
  await assert.rejects(registerOAuthClient(() => assert.fail("no request"), github, { redirectUri: "http://127.0.0.1:1/callback" }),
    /pre-registered client.*https:\/\/github\.com\/settings\/applications\/new.*Enable Device Flow.*client ID/);
});

test("only GitHub's authorization server uses the device flow", () => {
  assert.equal(usesDeviceFlow(github), true);
  assert.equal(usesDeviceFlow({ ...github, deviceAuthorizationEndpoint: undefined }), false);
  for (const host of ["github.com.example.com", "notgithub.com", "evilghe.com"]) {
    assert.equal(usesDeviceFlow({ ...github, authorizationServer: `https://${host}/login/oauth` }), false, host);
  }
});

test("OAuth errors are reported for HTTP 200 and 400 without repeating server text", async () => {
  for (const status of [200, 400]) {
    const reply = (error) => async () => Response.json({ error, error_description: "<secret detail>" }, { status });
    const options = { metadata: github, deviceCode: "device-1", clientId: "client-1", resource: "https://api.githubcopilot.com/mcp/" };
    assert.equal(await pollDeviceAuthorization(reply("authorization_pending"), options), "pending");
    assert.equal(await pollDeviceAuthorization(reply("slow_down"), options), "slow_down");
    await assert.rejects(pollDeviceAuthorization(reply("access_denied"), options), /declined/);
    await assert.rejects(pollDeviceAuthorization(reply("bad_thing"), options),
      (error) => /refused \(bad_thing\)/.test(error.message) && !/secret detail/.test(error.message));
    await assert.rejects(startDeviceAuthorization(reply("device_flow_disabled"), github, options), /Enable Device Flow/);
  }
});

test("device authorization refuses an insecure verification address", async () => {
  const reply = async () => Response.json({ device_code: "d", user_code: "AB-CD", verification_uri: "http://example.com/device" });
  await assert.rejects(startDeviceAuthorization(reply, github, { clientId: "c", resource: "https://example.com/mcp" }), /HTTPS/);
});
