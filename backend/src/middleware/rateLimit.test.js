import assert from "node:assert/strict";
import test from "node:test";
import { createRateLimiter } from "./rateLimit.js";

function runMiddleware(middleware, ip = "127.0.0.1") {
  const headers = new Map();
  let nextCalled = false;
  let statusCode = 200;
  let body;
  const request = { ip };
  const response = {
    setHeader(name, value) {
      headers.set(name, value);
    },
    status(code) {
      statusCode = code;
      return this;
    },
    json(value) {
      body = value;
      return this;
    },
  };

  middleware(request, response, () => {
    nextCalled = true;
  });

  return { body, headers, nextCalled, statusCode };
}

test("rate limiter blocks attempts above the configured maximum", () => {
  let currentTime = 1_000;
  const limiter = createRateLimiter({
    max: 2,
    windowMs: 60_000,
    now: () => currentTime,
  });

  assert.equal(runMiddleware(limiter).nextCalled, true);
  assert.equal(runMiddleware(limiter).nextCalled, true);

  const blocked = runMiddleware(limiter);
  assert.equal(blocked.nextCalled, false);
  assert.equal(blocked.statusCode, 429);
  assert.equal(blocked.headers.get("Retry-After"), "60");
  assert.match(blocked.body.message, /too many attempts/i);

  currentTime += 60_000;
  assert.equal(runMiddleware(limiter).nextCalled, true);
});

test("rate limiter keeps independent counters for different clients", () => {
  const limiter = createRateLimiter({ max: 1 });

  assert.equal(runMiddleware(limiter, "192.0.2.1").nextCalled, true);
  assert.equal(runMiddleware(limiter, "192.0.2.2").nextCalled, true);
  assert.equal(runMiddleware(limiter, "192.0.2.1").statusCode, 429);
});
