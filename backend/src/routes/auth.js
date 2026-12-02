import { promisify } from "node:util";
import {
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual,
} from "node:crypto";
import { Router } from "express";
import mongoose from "mongoose";
import Session from "../models/Session.js";
import User from "../models/User.js";
import { requireAuth, hashSessionToken } from "../middleware/requireAuth.js";
import { createRateLimiter } from "../middleware/rateLimit.js";
import { profileResponse } from "../utils/finance.js";

const router = Router();
const scrypt = promisify(scryptCallback);
const sessionDurationMs = 1000 * 60 * 60 * 24 * 30;
const cookieName = "bloom_session";
const googleStateCookieName = "bloom_google_state";
const secureCookie = process.env.NODE_ENV === "production";
const sameSite = secureCookie ? "None" : "Lax";
const authRateLimit = createRateLimiter();

async function verifyRecaptcha(token, response) {
  const secret = process.env.RECAPTCHA_SECRET_KEY;
  if (!secret) {
    return response.status(503).json({
      message: "Signup verification is not configured. Set RECAPTCHA_SECRET_KEY in the backend environment.",
    });
  }
  if (!token || token.length > 4096) {
    return response.status(400).json({ message: "Complete the reCAPTCHA check before signing up." });
  }

  let verificationResponse;
  try {
    verificationResponse = await fetch("https://www.google.com/recaptcha/api/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret, response: token }),
    });
  } catch (error) {
    console.error("Google reCAPTCHA verification request failed:", error);
    return response.status(503).json({
      message: "Could not verify reCAPTCHA right now. Please try again.",
    });
  }
  if (!verificationResponse.ok) {
    return response.status(503).json({
      message: "Could not verify reCAPTCHA right now. Please try again.",
    });
  }

  const verification = await verificationResponse.json();
  if (verification.success !== true) {
    return response.status(400).json({ message: "Complete the reCAPTCHA check before signing up." });
  }
  return null;
}

function googleConfig() {
  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_CALLBACK_URL } = process.env;
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_CALLBACK_URL) return null;
  return {
    clientId: GOOGLE_CLIENT_ID,
    clientSecret: GOOGLE_CLIENT_SECRET,
    callbackUrl: GOOGLE_CALLBACK_URL,
  };
}

function frontendUrl(searchParams = {}) {
  const origin = (process.env.FRONTEND_ORIGIN ?? "http://localhost:3000")
    .split(",")[0]
    .trim();
  const url = new URL("/", origin);
  for (const [key, value] of Object.entries(searchParams)) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}

function setSessionCookie(response, token) {
  response.append(
    "Set-Cookie",
    `${cookieName}=${encodeURIComponent(token)}; HttpOnly; Path=/api; SameSite=${sameSite}; Max-Age=${sessionDurationMs / 1000}${secureCookie ? "; Secure" : ""}`,
  );
}

function setGoogleStateCookie(response, state) {
  response.append(
    "Set-Cookie",
    `${googleStateCookieName}=${encodeURIComponent(state)}; HttpOnly; Path=/api/auth/google; SameSite=Lax; Max-Age=600${secureCookie ? "; Secure" : ""}`,
  );
}

function clearGoogleStateCookie(response) {
  response.append(
    "Set-Cookie",
    `${googleStateCookieName}=; HttpOnly; Path=/api/auth/google; SameSite=Lax; Max-Age=0${secureCookie ? "; Secure" : ""}`,
  );
}

function clearSessionCookie(response) {
  response.append(
    "Set-Cookie",
    `${cookieName}=; HttpOnly; Path=/api; SameSite=${sameSite}; Max-Age=0${secureCookie ? "; Secure" : ""}`,
  );
}

function readCookie(request, name) {
  const encoded = (request.headers.cookie ?? "")
    .split(";")
    .map((cookie) => cookie.trim())
    .find((cookie) => cookie.startsWith(`${name}=`))
    ?.slice(name.length + 1);
  if (!encoded) return null;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}

function failGoogleAuth(response) {
  clearGoogleStateCookie(response);
  return response.redirect(303, frontendUrl({ google_error: "1" }));
}

async function createSession(user, response) {
  const token = randomBytes(32).toString("base64url");
  await Session.create({
    userId: user._id,
    tokenHash: hashSessionToken(token),
    expiresAt: new Date(Date.now() + sessionDurationMs),
  });
  setSessionCookie(response, token);
}

async function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  const derived = await scrypt(password, salt, 64);
  return `${salt}:${derived.toString("hex")}`;
}

async function verifyPassword(password, storedHash) {
  const [salt, expectedHex] = storedHash.split(":");
  const expected = Buffer.from(expectedHex, "hex");
  const actual = await scrypt(password, salt, expected.length);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

router.post("/register", authRateLimit, async (request, response) => {
  const name = typeof request.body.name === "string" ? request.body.name.trim() : "";
  const email = typeof request.body.email === "string" ? request.body.email.trim().toLowerCase() : "";
  const password = typeof request.body.password === "string" ? request.body.password : "";
  const recaptchaToken = typeof request.body.recaptchaToken === "string"
    ? request.body.recaptchaToken.trim()
    : "";

  if (name.length < 1 || name.length > 80) {
    return response.status(400).json({ message: "Name must be between 1 and 80 characters." });
  }
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return response.status(400).json({ message: "Enter a valid email address." });
  }
  if (password.length < 8 || password.length > 128) {
    return response.status(400).json({ message: "Password must be between 8 and 128 characters." });
  }

  const recaptchaError = await verifyRecaptcha(recaptchaToken, response);
  if (recaptchaError) return recaptchaError;

  const existingUser = await User.exists({ email });
  if (existingUser) {
    return response.status(409).json({ message: "An account with that email already exists." });
  }

  const user = await User.create({ name, email, passwordHash: await hashPassword(password) });
  await createSession(user, response);
  return response.status(201).json({ user: profileResponse(user) });
});

router.post("/login", authRateLimit, async (request, response) => {
  const email = typeof request.body.email === "string" ? request.body.email.trim().toLowerCase() : "";
  const password = typeof request.body.password === "string" ? request.body.password : "";
  const user = await User.findOne({ email }).select("+passwordHash");
  if (!user || !user.passwordHash || !(await verifyPassword(password, user.passwordHash))) {
    return response.status(401).json({ message: "Email or password is incorrect." });
  }

  await createSession(user, response);
  return response.json({ user: profileResponse(user) });
});

router.get("/google", (request, response) => {
  const config = googleConfig();
  if (!config) {
    return response.status(503).json({
      message: "Google sign-in is not configured. Set the Google OAuth variables in the backend environment.",
    });
  }

  const state = randomBytes(32).toString("base64url");
  setGoogleStateCookie(response, state);

  const authorizationUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authorizationUrl.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.callbackUrl,
    response_type: "code",
    scope: "openid email profile",
    state,
  }).toString();
  return response.redirect(302, authorizationUrl.toString());
});

router.get("/google/callback", async (request, response) => {
  const config = googleConfig();
  const state = typeof request.query.state === "string" ? request.query.state : "";
  const storedState = readCookie(request, googleStateCookieName) ?? "";
  const stateMatches = state.length === storedState.length &&
    state.length > 0 &&
    timingSafeEqual(Buffer.from(state), Buffer.from(storedState));

  if (!config || !stateMatches || typeof request.query.code !== "string" || request.query.error) {
    return failGoogleAuth(response);
  }

  let tokenResponse;
  try {
    tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code: request.query.code,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: config.callbackUrl,
        grant_type: "authorization_code",
      }),
    });
  } catch (error) {
    console.error("Google OAuth token request failed:", error);
    return failGoogleAuth(response);
  }
  if (!tokenResponse.ok) return failGoogleAuth(response);

  const tokenData = await tokenResponse.json();
  if (typeof tokenData.access_token !== "string") return failGoogleAuth(response);

  let profileResponse;
  try {
    profileResponse = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
  } catch (error) {
    console.error("Google profile request failed:", error);
    return failGoogleAuth(response);
  }
  if (!profileResponse.ok) return failGoogleAuth(response);

  const googleProfile = await profileResponse.json();
  const googleId = typeof googleProfile.sub === "string" ? googleProfile.sub : "";
  const email = typeof googleProfile.email === "string"
    ? googleProfile.email.trim().toLowerCase()
    : "";
  if (
    !googleId ||
    !email ||
    email.length > 254 ||
    googleProfile.email_verified !== true ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    return failGoogleAuth(response);
  }

  let user = await User.findOne({ googleId }).select("+googleId");
  if (!user) {
    user = await User.findOne({ email }).select("+googleId");
    if (user) {
      if (user.googleId && user.googleId !== googleId) return failGoogleAuth(response);
      user.googleId = googleId;
      await user.save();
    } else {
      const name = typeof googleProfile.name === "string" && googleProfile.name.trim()
        ? googleProfile.name.trim().slice(0, 80)
        : email.split("@")[0].slice(0, 80);
      user = await User.create({ name, email, googleId });
    }
  }

  await createSession(user, response);
  clearGoogleStateCookie(response);
  return response.redirect(303, frontendUrl());
});

router.get("/me", requireAuth, (request, response) => {
  response.json({ user: profileResponse(request.user) });
});

router.post("/logout", requireAuth, async (request, response) => {
  if (request.sessionId) {
    await Session.deleteOne({ _id: request.sessionId });
  }
  clearSessionCookie(response);
  response.status(204).end();
});

router.use((error, request, response, next) => {
  if (error instanceof mongoose.Error.ValidationError) {
    return response.status(400).json({ message: "Please check your account details and try again." });
  }
  return next(error);
});

export default router;
