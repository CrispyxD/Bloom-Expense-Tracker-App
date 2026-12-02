const defaultWindowMs = 15 * 60 * 1000;

export function createRateLimiter({
  windowMs = defaultWindowMs,
  max = 20,
  message = "Too many attempts. Please wait a few minutes and try again.",
  key = (request) => request.ip ?? request.socket?.remoteAddress ?? "unknown",
  now = Date.now,
} = {}) {
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new TypeError("windowMs must be a positive number.");
  }
  if (!Number.isInteger(max) || max < 1) {
    throw new TypeError("max must be a positive integer.");
  }

  const clients = new Map();
  let nextCleanupAt = 0;

  return function rateLimit(request, response, next) {
    const currentTime = now();

    if (currentTime >= nextCleanupAt) {
      for (const [clientKey, client] of clients) {
        if (client.resetAt <= currentTime) clients.delete(clientKey);
      }
      nextCleanupAt = currentTime + windowMs;
    }

    const clientKey = String(key(request));
    let client = clients.get(clientKey);
    if (!client || client.resetAt <= currentTime) {
      client = { count: 0, resetAt: currentTime + windowMs };
      clients.set(clientKey, client);
    }

    const resetInSeconds = Math.max(1, Math.ceil((client.resetAt - currentTime) / 1000));
    response.setHeader("RateLimit-Limit", String(max));
    response.setHeader("RateLimit-Remaining", String(Math.max(0, max - client.count - 1)));
    response.setHeader("RateLimit-Reset", String(resetInSeconds));

    if (client.count >= max) {
      response.setHeader("Retry-After", String(resetInSeconds));
      return response.status(429).json({ message });
    }

    client.count += 1;
    return next();
  };
}
