import assert from "node:assert/strict";
import { once } from "node:events";
import test, { after, before } from "node:test";
import app from "./app.js";

let server;
let apiUrl;

before(async () => {
  server = app.listen(0);
  await once(server, "listening");
  apiUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (!server) return;
  server.close();
  await once(server, "close");
});

test("health endpoint reports that the API is available", async () => {
  const response = await fetch(`${apiUrl}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok" });
});

test("finance endpoints reject requests without an authenticated session", async () => {
  const response = await fetch(`${apiUrl}/api/transactions`, {
    headers: { Origin: process.env.FRONTEND_ORIGIN ?? "http://localhost:3000" },
  });
  assert.equal(response.status, 401);
});

test("finance writes reject origins outside the configured frontend", async () => {
  const response = await fetch(`${apiUrl}/api/transactions`, {
    method: "POST",
    headers: {
      Origin: "https://untrusted.example",
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  assert.equal(response.status, 403);
});

test("Google sign-in redirects to Google with a CSRF state cookie", async () => {
  const previous = {
    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
    GOOGLE_CALLBACK_URL: process.env.GOOGLE_CALLBACK_URL,
  };
  process.env.GOOGLE_CLIENT_ID = "test-google-client";
  process.env.GOOGLE_CLIENT_SECRET = "test-google-secret";
  process.env.GOOGLE_CALLBACK_URL = "http://localhost:4000/api/auth/google/callback";

  try {
    const response = await fetch(`${apiUrl}/api/auth/google`, { redirect: "manual" });
    const authorizationUrl = new URL(response.headers.get("location"));
    assert.equal(response.status, 302);
    assert.equal(authorizationUrl.origin, "https://accounts.google.com");
    assert.equal(authorizationUrl.searchParams.get("client_id"), "test-google-client");
    assert.equal(authorizationUrl.searchParams.get("redirect_uri"), process.env.GOOGLE_CALLBACK_URL);
    assert.ok(authorizationUrl.searchParams.get("state"));
    assert.match(response.headers.get("set-cookie"), /bloom_google_state=.*HttpOnly/);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("Google sign-in reports missing OAuth configuration", async () => {
  const previous = {
    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
    GOOGLE_CALLBACK_URL: process.env.GOOGLE_CALLBACK_URL,
  };
  delete process.env.GOOGLE_CLIENT_ID;
  delete process.env.GOOGLE_CLIENT_SECRET;
  delete process.env.GOOGLE_CALLBACK_URL;

  try {
    const response = await fetch(`${apiUrl}/api/auth/google`);
    assert.equal(response.status, 503);
    assert.match((await response.json()).message, /Google sign-in is not configured/);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("Google callback rejects a mismatched OAuth state", async () => {
  const previous = {
    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
    GOOGLE_CALLBACK_URL: process.env.GOOGLE_CALLBACK_URL,
  };
  process.env.GOOGLE_CLIENT_ID = "test-google-client";
  process.env.GOOGLE_CLIENT_SECRET = "test-google-secret";
  process.env.GOOGLE_CALLBACK_URL = "http://localhost:4000/api/auth/google/callback";

  try {
    const response = await fetch(
      `${apiUrl}/api/auth/google/callback?code=test-code&state=request-state`,
      {
        headers: { Cookie: "bloom_google_state=cookie-state" },
        redirect: "manual",
      },
    );
    assert.equal(response.status, 303);
    assert.equal(new URL(response.headers.get("location")).searchParams.get("google_error"), "1");
    assert.match(response.headers.get("set-cookie"), /bloom_google_state=.*Max-Age=0/);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("Registration requires configured and completed reCAPTCHA verification", async () => {
  const previous = process.env.RECAPTCHA_SECRET_KEY;
  const request = (body) => fetch(`${apiUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const details = { name: "Test User", email: "captcha@example.com", password: "password123" };

  try {
    delete process.env.RECAPTCHA_SECRET_KEY;
    const unconfiguredResponse = await request(details);
    assert.equal(unconfiguredResponse.status, 503);

    process.env.RECAPTCHA_SECRET_KEY = "test-recaptcha-secret";
    const missingTokenResponse = await request(details);
    assert.equal(missingTokenResponse.status, 400);
    assert.match((await missingTokenResponse.json()).message, /Complete the reCAPTCHA check/);
  } finally {
    if (previous === undefined) delete process.env.RECAPTCHA_SECRET_KEY;
    else process.env.RECAPTCHA_SECRET_KEY = previous;
  }
});
