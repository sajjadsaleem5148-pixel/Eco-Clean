const fs = require("fs");
const path = require("path");

if (!fs.existsSync("package.json") || !fs.existsSync("app")) {
  console.error("FAILED: Run this script from the project root folder. Nothing was written.");
  process.exit(1);
}

function read(f) {
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null;
}

function count(text, part) {
  return text.split(part).length - 1;
}

// ---- Checks first. If anything is not as expected, nothing is written. ----
const required = [
  "lib/totp.js",
  "lib/security/stepUp.js",
  "lib/security/rateLimit.js",
  "lib/audit/log.js",
  "lib/auth/session.js",
  "lib/auth/guards.js",
  "lib/permissions/roles.js",
  "auth.js",
  "actions/adminAuth.js",
  "components/forms/AdminLoginForm.js",
  "models/User.js",
  "tests/integration/helpers.js",
  "tests/integration/actionHelpers.js",
  "vitest.config.mjs",
  "vitest.integration.config.mjs",
  "node_modules/vitest",
  "node_modules/bcryptjs",
];
const missing = required.filter((f) => !fs.existsSync(f));
if (missing.length > 0) {
  console.error("FAILED: These files were not found:");
  missing.forEach((f) => console.error(" - " + f));
  console.error("Nothing was written.");
  process.exit(1);
}

const userSrc = read("models/User.js");
const authSrc = read("auth.js");
const adminAuthSrc = read("actions/adminAuth.js");
const formSrc = read("components/forms/AdminLoginForm.js");
const problems = [];

if (!read("lib/security/stepUp.js").includes("verifyCurrentPassword")) problems.push("lib/security/stepUp.js has no verifyCurrentPassword");
if (!/hit/.test(read("lib/security/rateLimit.js")) || !/makeKey/.test(read("lib/security/rateLimit.js"))) {
  problems.push("lib/security/rateLimit.js has no hit or makeKey");
}

const USER_ANCHOR = "isRootAdmin: { type: Boolean, default: false },";
const userDone = userSrc.includes("mfaEnabled");
if (!userDone && count(userSrc, USER_ANCHOR) !== 1) problems.push("models/User.js: the isRootAdmin line was not found exactly once");

const authDone = authSrc.includes("secondFactorAllows");
if (!authDone) {
  ["async authorize(raw)", 'select("+passwordHash")', "const ok = await bcrypt.compare", "loginSchema"].forEach((part) => {
    if (!authSrc.includes(part)) problems.push("auth.js does not look like the file I was shown (missing: " + part + ")");
  });
}

const adminDone = adminAuthSrc.includes("passwordNeedsCode");
if (!adminDone) {
  ["adminLoginAction", "getRoleByEmail", "signOut"].forEach((part) => {
    if (!adminAuthSrc.includes(part)) problems.push("actions/adminAuth.js does not look like the file I was shown (missing: " + part + ")");
  });
}

const formDone = formSrc.includes("mfaCode");
if (!formDone && !formSrc.includes("Sign in to Control Center")) {
  problems.push("components/forms/AdminLoginForm.js does not look like the file I was shown");
}

if (problems.length > 0) {
  console.error("STOPPED. Nothing was written:");
  problems.forEach((p) => console.error(" - " + p));
  process.exit(1);
}

const backupDir = "scripts/backup-mfa";
fs.mkdirSync(backupDir, { recursive: true });

function backupOnce(file) {
  const dest = path.join(backupDir, file.replace(/[\\/]/g, "__") + ".bak");
  if (!fs.existsSync(dest)) fs.copyFileSync(file, dest);
}

const written = [];

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content.trimStart(), "utf8");
  written.push(file);
  console.log("Written:", file);
}

// ---------------------------------------------------------------- new files
write("lib/mfaCrypto.js", `
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

// AES-256-GCM. The stored text looks like: v1.iv.tag.data (each part in base64).
const VERSION = "v1";

export function parseKey(value) {
  const key = Buffer.from(String(value == null ? "" : value), "base64");
  if (key.length !== 32) throw new Error("The MFA key must be 32 bytes written in base64.");
  return key;
}

export function getKeyFromEnv() {
  return parseKey(process.env.MFA_ENCRYPTION_KEY);
}

export function isKeyConfigured() {
  try {
    getKeyFromEnv();
    return true;
  } catch (err) {
    return false;
  }
}

export function encryptSecret(plain, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64"), tag.toString("base64"), data.toString("base64")].join(".");
}

// Throws when the text is unreadable, was changed, or the key is wrong.
export function decryptSecret(payload, key) {
  const parts = String(payload == null ? "" : payload).split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) throw new Error("Unreadable secret");
  const iv = Buffer.from(parts[1], "base64");
  const tag = Buffer.from(parts[2], "base64");
  const data = Buffer.from(parts[3], "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}
`);

write("services/mfa.js", `
import bcrypt from "bcryptjs";
import connectDB from "@/lib/db/connect";
import User from "@/models/User";
import { hit, makeKey } from "@/lib/security/rateLimit";
import { verifyTotp, normalizeBackupCode } from "@/lib/totp";
import { decryptSecret, getKeyFromEnv } from "@/lib/mfaCrypto";

// user: a user document loaded with +mfaSecret and +mfaBackupCodes.
// Returns true only when the code is right AND has not been used before. It never throws.
export async function verifySecondFactor(user, code) {
  try {
    const text = String(code == null ? "" : code).trim();

    if (/^[0-9]{6}$/.test(text)) {
      if (!user.mfaSecret) return false;
      let secret;
      try {
        secret = decryptSecret(user.mfaSecret, getKeyFromEnv());
      } catch (err) {
        return false;
      }
      const counter = verifyTotp(secret, text, Date.now());
      if (counter === null) return false;
      // The counter may only go up, so the same code cannot be used twice.
      const res = await User.updateOne(
        {
          _id: user._id,
          $or: [{ mfaLastCounter: { $exists: false } }, { mfaLastCounter: null }, { mfaLastCounter: { $lt: counter } }],
        },
        { $set: { mfaLastCounter: counter } }
      );
      return res.modifiedCount === 1;
    }

    const normalized = normalizeBackupCode(text);
    if (!normalized) return false;
    const hashes = user.mfaBackupCodes || [];
    for (const hash of hashes) {
      if (await bcrypt.compare(normalized, hash)) {
        // The filter holds the hash, so two requests at the same time cannot both use one code.
        const res = await User.updateOne({ _id: user._id, mfaBackupCodes: hash }, { $pull: { mfaBackupCodes: hash } });
        return res.modifiedCount === 1;
      }
    }
    return false;
  } catch (err) {
    console.error("Second factor check failed:", err.message);
    return false;
  }
}

// Used by sign-in. A person without MFA passes. A person with MFA needs a right code,
// and only a limited number of tries are allowed (this also protects the direct sign-in route).
export async function secondFactorAllows(user, code) {
  if (!user.mfaEnabled) return true;
  if (!code) return false;
  try {
    const limit = await hit(makeKey("mfa-user", String(user._id)), 8, 15 * 60);
    if (!limit.ok) return false;
  } catch (err) {
    return false;
  }
  return verifySecondFactor(user, code);
}

// True only after the password was right for an active account that has MFA on.
export async function passwordNeedsCode(email, password) {
  try {
    await connectDB();
    const user = await User.findOne({ email: email, deletedAt: null }).select("+passwordHash");
    if (!user || user.status !== "ACTIVE") return false;
    const ok = await bcrypt.compare(password, user.passwordHash);
    return ok && user.mfaEnabled === true;
  } catch (err) {
    console.error("MFA lookup failed:", err.message);
    return false;
  }
}
`);

write("actions/mfa.js", `
"use server";

import bcrypt from "bcryptjs";
import { revalidatePath } from "next/cache";
import connectDB from "@/lib/db/connect";
import User from "@/models/User";
import { getCurrentUser } from "@/lib/auth/session";
import { ADMIN_ROLES } from "@/lib/permissions/roles";
import { verifyCurrentPassword } from "@/lib/security/stepUp";
import { hit, makeKey } from "@/lib/security/rateLimit";
import { writeAudit } from "@/lib/audit/log";
import { generateSecret, otpauthUri, verifyTotp, generateBackupCodes, normalizeBackupCode } from "@/lib/totp";
import { encryptSecret, decryptSecret, getKeyFromEnv, isKeyConfigured } from "@/lib/mfaCrypto";
import { verifySecondFactor } from "@/services/mfa";

const NO_PERMISSION = { error: "You do not have permission to do this." };
const FAILED = { error: "Something went wrong. Please try again." };

async function currentAdmin() {
  const user = await getCurrentUser();
  if (!user || !ADMIN_ROLES.includes(user.role)) return null;
  return user;
}

function stepUpMessage(check) {
  return check.reason === "LIMITED"
    ? "Too many attempts. Please try again in 15 minutes."
    : "Your password is incorrect.";
}

export async function startMfaSetupAction(prevState, formData) {
  const user = await currentAdmin();
  if (!user) return NO_PERMISSION;
  if (!isKeyConfigured()) {
    return { error: "Multi-factor sign-in is not set up on this server (MFA_ENCRYPTION_KEY is missing)." };
  }
  const password = String(formData.get("adminPassword") || "");
  if (!password) return { error: "Please enter your own password to confirm." };

  try {
    const check = await verifyCurrentPassword(user.id, password);
    if (!check.ok) return { error: stepUpMessage(check) };

    await connectDB();
    const doc = await User.findById(user.id).select("email mfaEnabled");
    if (!doc) return FAILED;
    if (doc.mfaEnabled) return { error: "Multi-factor sign-in is already on." };

    const secret = generateSecret();
    // The secret is saved encrypted. MFA stays off until the first code is confirmed.
    const res = await User.updateOne(
      { _id: user.id, mfaEnabled: { $ne: true } },
      { $set: { mfaSecret: encryptSecret(secret, getKeyFromEnv()) } }
    );
    if (res.matchedCount !== 1) return FAILED;

    await writeAudit({ actor: user.id, action: "mfa.setup_started", targetType: "User", targetId: String(user.id) });

    return {
      secret: secret,
      spaced: secret.match(/.{1,4}/g).join(" "),
      uri: otpauthUri({ issuer: "ECO-CLEAN", account: doc.email, secret: secret }),
    };
  } catch (err) {
    console.error("Start MFA setup failed:", err.message);
    return FAILED;
  }
}

export async function confirmMfaSetupAction(prevState, formData) {
  const user = await currentAdmin();
  if (!user) return NO_PERMISSION;
  const code = String(formData.get("code") || "").trim();
  if (!/^[0-9]{6}$/.test(code)) return { error: "Enter the 6 digit code from your authenticator app." };

  try {
    const limit = await hit(makeKey("mfa-setup", String(user.id)), 10, 15 * 60);
    if (!limit.ok) return { error: "Too many attempts. Please try again in 15 minutes." };

    await connectDB();
    const doc = await User.findById(user.id).select("+mfaSecret mfaEnabled");
    if (!doc || doc.mfaEnabled || !doc.mfaSecret) {
      return { error: "There is no setup waiting to be confirmed. Start again." };
    }

    let secret;
    try {
      secret = decryptSecret(doc.mfaSecret, getKeyFromEnv());
    } catch (err) {
      return { error: "The saved setup could not be read. Start again." };
    }
    const counter = verifyTotp(secret, code, Date.now());
    if (counter === null) {
      return { error: "That code is not correct. Check the time on your phone and try again." };
    }

    const codes = generateBackupCodes(8);
    const hashes = await Promise.all(codes.map((c) => bcrypt.hash(normalizeBackupCode(c), 10)));
    const res = await User.updateOne(
      { _id: user.id, mfaEnabled: { $ne: true } },
      { $set: { mfaEnabled: true, mfaBackupCodes: hashes, mfaLastCounter: counter } }
    );
    if (res.modifiedCount !== 1) return FAILED;

    await writeAudit({ actor: user.id, action: "mfa.enabled", targetType: "User", targetId: String(user.id) });

    // The page is not refreshed here, so the recovery codes stay on screen until the person leaves.
    return { success: "Multi-factor sign-in is on.", backupCodes: codes };
  } catch (err) {
    console.error("Confirm MFA setup failed:", err.message);
    return FAILED;
  }
}

export async function disableMfaAction(prevState, formData) {
  const user = await currentAdmin();
  if (!user) return NO_PERMISSION;
  const password = String(formData.get("adminPassword") || "");
  const code = String(formData.get("code") || "").trim();
  if (!password || !code) return { error: "Enter your password and a code from your authenticator app or a recovery code." };

  try {
    const check = await verifyCurrentPassword(user.id, password);
    if (!check.ok) return { error: stepUpMessage(check) };

    const limit = await hit(makeKey("mfa-user", String(user.id)), 8, 15 * 60);
    if (!limit.ok) return { error: "Too many attempts. Please try again in 15 minutes." };

    await connectDB();
    const doc = await User.findById(user.id).select("+mfaSecret +mfaBackupCodes mfaEnabled");
    if (!doc || !doc.mfaEnabled) return { error: "Multi-factor sign-in is not on." };

    const ok = await verifySecondFactor(doc, code);
    if (!ok) return { error: "That code is not correct, or it was already used." };

    await User.updateOne(
      { _id: user.id },
      { $set: { mfaEnabled: false }, $unset: { mfaSecret: "", mfaBackupCodes: "", mfaLastCounter: "" } }
    );
    await writeAudit({ actor: user.id, action: "mfa.disabled", targetType: "User", targetId: String(user.id) });
  } catch (err) {
    console.error("Disable MFA failed:", err.message);
    return FAILED;
  }

  revalidatePath("/admin/security/mfa");
  return { success: "Multi-factor sign-in is off." };
}
`);

write("components/forms/MfaForms.js", `
"use client";

import { useActionState } from "react";
import { startMfaSetupAction, confirmMfaSetupAction, disableMfaAction } from "@/actions/mfa";

const field = "min-h-11 w-full rounded-md border border-gray-300 px-3 py-2 text-sm";
const button = "min-h-11 rounded-md bg-emerald-700 px-5 py-2 text-sm font-semibold text-white hover:bg-emerald-800 disabled:opacity-50";
const dangerButton = "min-h-11 rounded-md bg-red-700 px-5 py-2 text-sm font-semibold text-white hover:bg-red-800 disabled:opacity-50";

function Feedback({ state }) {
  return (
    <>
      {state?.error && (
        <p role="alert" className="rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-800">{state.error}</p>
      )}
      {state?.success && (
        <p role="status" className="rounded-md border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-900">{state.success}</p>
      )}
    </>
  );
}

export function MfaSetup() {
  const [start, startAction, startPending] = useActionState(startMfaSetupAction, null);
  const [confirm, confirmAction, confirmPending] = useActionState(confirmMfaSetupAction, null);
  const done = Boolean(confirm && confirm.backupCodes);

  return (
    <div className="space-y-6">
      {!start?.secret && (
        <form action={startAction} className="space-y-4">
          <div>
            <label htmlFor="mfa-start-password" className="mb-1 block text-sm font-medium">Your own password (to confirm)</label>
            <input id="mfa-start-password" name="adminPassword" type="password" required autoComplete="current-password" className={field} />
          </div>
          <Feedback state={start} />
          <button type="submit" disabled={startPending} className={button}>
            {startPending ? "Starting..." : "Start setup"}
          </button>
        </form>
      )}

      {start?.secret && !done && (
        <div className="space-y-4">
          <ol className="list-decimal space-y-2 pl-5 text-sm text-gray-800">
            <li>Open your authenticator app (for example Google Authenticator or Microsoft Authenticator).</li>
            <li>Choose to add an account with a setup key (enter a key manually). Do not scan anything.</li>
            <li>Account name: ECO-CLEAN. Type of key: time based. Enter this key:</li>
          </ol>
          <p className="break-all rounded-md border border-gray-300 bg-gray-50 p-3 font-mono text-base font-semibold">{start.spaced}</p>
          <form action={confirmAction} className="space-y-4">
            <div>
              <label htmlFor="mfa-confirm-code" className="mb-1 block text-sm font-medium">The 6 digit code your app shows now</label>
              <input id="mfa-confirm-code" name="code" type="text" inputMode="numeric" required minLength={6} maxLength={6}
                autoComplete="one-time-code" className={field} />
            </div>
            <Feedback state={confirm} />
            <button type="submit" disabled={confirmPending} className={button}>
              {confirmPending ? "Checking..." : "Confirm and turn on"}
            </button>
          </form>
        </div>
      )}

      {done && (
        <div className="space-y-3">
          <Feedback state={confirm} />
          <p className="rounded-md border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
            Save these recovery codes now, in a password manager. They are shown only once. Each code works one time, and
            they are the way back in if you lose your phone.
          </p>
          <ul className="grid gap-2 sm:grid-cols-2">
            {confirm.backupCodes.map((c) => (
              <li key={c} className="rounded-md border border-gray-300 bg-gray-50 p-2 font-mono text-sm font-semibold">{c}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export function MfaDisable() {
  const [state, formAction, pending] = useActionState(disableMfaAction, null);

  return (
    <form action={formAction} className="space-y-4">
      <div>
        <label htmlFor="mfa-off-password" className="mb-1 block text-sm font-medium">Your own password</label>
        <input id="mfa-off-password" name="adminPassword" type="password" required autoComplete="current-password" className={field} />
      </div>
      <div>
        <label htmlFor="mfa-off-code" className="mb-1 block text-sm font-medium">A code from your app, or one recovery code</label>
        <input id="mfa-off-code" name="code" type="text" required maxLength={32} autoComplete="one-time-code" className={field} />
      </div>
      <Feedback state={state} />
      <button type="submit" disabled={pending} className={dangerButton}>
        {pending ? "Turning off..." : "Turn off multi-factor sign-in"}
      </button>
    </form>
  );
}
`);

write("app/admin/(panel)/security/mfa/page.js", `
import connectDB from "@/lib/db/connect";
import User from "@/models/User";
import { requireRole } from "@/lib/auth/guards";
import { ADMIN_ROLES } from "@/lib/permissions/roles";
import { isKeyConfigured } from "@/lib/mfaCrypto";
import { MfaSetup, MfaDisable } from "@/components/forms/MfaForms";
import StatusBadge from "@/components/ui/StatusBadge";
import ErrorNotice from "@/components/ui/ErrorNotice";

export const metadata = { title: "Multi-factor Sign-in | ECO-CLEAN" };
export const dynamic = "force-dynamic";

export default async function AdminMfaPage() {
  const user = await requireRole(ADMIN_ROLES, "/admin/login");

  let enabled = false;
  let loadError = false;
  try {
    await connectDB();
    const doc = await User.findById(user.id).select("mfaEnabled").lean();
    enabled = Boolean(doc && doc.mfaEnabled);
  } catch (err) {
    console.error("Load MFA status failed:", err.message);
    loadError = true;
  }
  const keyOk = isKeyConfigured();

  return (
    <div className="space-y-6">
      <section className="rounded-lg border border-gray-200 bg-white p-5">
        <h1 className="text-2xl font-bold text-gray-900">Multi-factor sign-in</h1>
        <p className="mt-2 text-sm text-gray-700">
          After your password, sign-in asks for a 6 digit code from an authenticator app on your phone. This is optional and
          is turned on for your own account only. Sign in through the staff sign-in page.
        </p>
        {loadError && (
          <div className="mt-4">
            <ErrorNotice>Your status could not be loaded. The database may be unavailable.</ErrorNotice>
          </div>
        )}
        {!loadError && (
          <p className="mt-3 text-sm text-gray-800">
            Status: <StatusBadge status={enabled ? "ACTIVE" : "DRAFT"} label={enabled ? "On" : "Off"} />
          </p>
        )}
        {!keyOk && (
          <p className="mt-4 rounded-md border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
            The server has no MFA_ENCRYPTION_KEY, so codes from an authenticator app cannot be set up or checked. Recovery
            codes still work for accounts that already have MFA on.
          </p>
        )}
      </section>

      {!loadError && !enabled && keyOk && (
        <section className="rounded-lg border border-gray-200 bg-white p-5">
          <h2 className="mb-3 text-lg font-semibold">Turn on</h2>
          <MfaSetup />
        </section>
      )}

      {!loadError && enabled && (
        <section className="rounded-lg border border-gray-200 bg-white p-5">
          <h2 className="mb-3 text-lg font-semibold">Turn off</h2>
          <MfaDisable />
        </section>
      )}
    </div>
  );
}
`);

write("tests/unit/mfaCrypto.test.js", `
import { describe, it, expect } from "vitest";
import { randomBytes } from "node:crypto";
import { parseKey, encryptSecret, decryptSecret } from "@/lib/mfaCrypto";

const key = randomBytes(32);

describe("encryptSecret and decryptSecret", () => {
  it("gives the same secret back", () => {
    const text = encryptSecret("GEZDGNBVGY3TQOJQ", key);
    expect(decryptSecret(text, key)).toBe("GEZDGNBVGY3TQOJQ");
  });

  it("gives a different result every time and never contains the secret", () => {
    const a = encryptSecret("GEZDGNBVGY3TQOJQ", key);
    const b = encryptSecret("GEZDGNBVGY3TQOJQ", key);
    expect(a).not.toBe(b);
    expect(a.includes("GEZDGNBVGY3TQOJQ")).toBe(false);
    expect(a.indexOf("v1.")).toBe(0);
  });

  it("refuses a wrong key", () => {
    const text = encryptSecret("SECRET", key);
    expect(() => decryptSecret(text, randomBytes(32))).toThrow();
  });

  it("refuses a message that was changed", () => {
    const parts = encryptSecret("SECRET", key).split(".");
    const data = Buffer.from(parts[3], "base64");
    data[0] = data[0] ^ 1;
    parts[3] = data.toString("base64");
    expect(() => decryptSecret(parts.join("."), key)).toThrow();
  });

  it("refuses text that is not a saved secret", () => {
    ["", "abc", "v2.a.b.c", null, undefined].forEach((v) => expect(() => decryptSecret(v, key)).toThrow());
  });
});

describe("parseKey", () => {
  it("accepts 32 bytes written in base64 and refuses anything else", () => {
    expect(parseKey(randomBytes(32).toString("base64")).length).toBe(32);
    ["", "short", undefined, null, randomBytes(16).toString("base64"), randomBytes(33).toString("base64")].forEach((v) => {
      expect(() => parseKey(v)).toThrow();
    });
  });
});
`);

write("tests/integration/mfa.test.js", `
import bcrypt from "bcryptjs";
import { randomBytes } from "node:crypto";
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";

vi.mock("@/lib/auth/session", () => ({
  getCurrentUser: async () => globalThis.__ecoUser || null,
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (url) => {
    const e = new Error("NEXT_REDIRECT");
    e.url = url;
    throw e;
  },
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

import { connectTestDb, clearDb, disconnectTestDb, makeUser } from "./helpers.js";
import { signInAs, signOut, form, run } from "./actionHelpers.js";
import { totp, generateSecret, generateBackupCodes } from "@/lib/totp";
import { encryptSecret, getKeyFromEnv } from "@/lib/mfaCrypto";
import { verifySecondFactor, secondFactorAllows, passwordNeedsCode } from "@/services/mfa";
import { startMfaSetupAction, confirmMfaSetupAction, disableMfaAction } from "@/actions/mfa";
import User from "@/models/User";
import AuditLog from "@/models/AuditLog";

const PASSWORD = "Admin-Pass-12345!";

beforeAll(async () => {
  await connectTestDb();
  process.env.MFA_ENCRYPTION_KEY = randomBytes(32).toString("base64");
});
beforeEach(async () => {
  await clearDb();
  signOut();
});
afterAll(disconnectTestDb);

async function mfaUser(extra) {
  const secret = generateSecret();
  const codes = generateBackupCodes(3);
  const hashes = await Promise.all(codes.map((c) => bcrypt.hash(c, 4)));
  const user = await makeUser(
    Object.assign(
      {
        role: "SUPER_ADMIN",
        passwordHash: bcrypt.hashSync(PASSWORD, 4),
        mfaEnabled: true,
        mfaSecret: encryptSecret(secret, getKeyFromEnv()),
        mfaBackupCodes: hashes,
      },
      extra || {}
    )
  );
  return { id: user._id, email: user.email, secret: secret, codes: codes };
}

function load(id) {
  return User.findById(id).select("+mfaSecret +mfaBackupCodes");
}

function wrongCodeFor(secret) {
  const right = totp(secret, Date.now());
  return right === "111111" ? "222222" : "111111";
}

describe("verifySecondFactor", () => {
  it("accepts the current code once and refuses the same code again", async () => {
    const u = await mfaUser();
    const code = totp(u.secret, Date.now());
    expect(await verifySecondFactor(await load(u.id), code)).toBe(true);
    expect(await verifySecondFactor(await load(u.id), code)).toBe(false);
  });

  it("refuses a wrong code and things that are not codes", async () => {
    const u = await mfaUser();
    for (const bad of [wrongCodeFor(u.secret), "", "abc", "12345", null, undefined]) {
      expect(await verifySecondFactor(await load(u.id), bad)).toBe(false);
    }
  });

  it("accepts each recovery code one time, typed in any style", async () => {
    const u = await mfaUser();
    const typed = u.codes[0].toLowerCase().replace("-", " ");
    expect(await verifySecondFactor(await load(u.id), typed)).toBe(true);
    expect(await verifySecondFactor(await load(u.id), u.codes[0])).toBe(false);
    expect((await load(u.id)).mfaBackupCodes).toHaveLength(2);
    expect(await verifySecondFactor(await load(u.id), u.codes[1])).toBe(true);
  });

  it("lets only one of two simultaneous requests use a recovery code", async () => {
    const u = await mfaUser();
    const doc = await load(u.id);
    const results = await Promise.all([verifySecondFactor(doc, u.codes[2]), verifySecondFactor(doc, u.codes[2])]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("refuses an app code when the key is wrong but still accepts a recovery code", async () => {
    const u = await mfaUser();
    const original = process.env.MFA_ENCRYPTION_KEY;
    try {
      process.env.MFA_ENCRYPTION_KEY = randomBytes(32).toString("base64");
      expect(await verifySecondFactor(await load(u.id), totp(u.secret, Date.now()))).toBe(false);
      expect(await verifySecondFactor(await load(u.id), u.codes[0])).toBe(true);
    } finally {
      process.env.MFA_ENCRYPTION_KEY = original;
    }
  });
});

describe("secondFactorAllows", () => {
  it("lets a person without MFA pass and needs a code from a person with MFA", async () => {
    const plain = await makeUser({ role: "SUPER_ADMIN" });
    expect(await secondFactorAllows(await load(plain._id), "")).toBe(true);

    const u = await mfaUser();
    expect(await secondFactorAllows(await load(u.id), "")).toBe(false);
    expect(await secondFactorAllows(await load(u.id), totp(u.secret, Date.now()))).toBe(true);
  });

  it("stops after eight tries, even with a right code", async () => {
    const u = await mfaUser();
    const wrong = wrongCodeFor(u.secret);
    for (let i = 0; i < 8; i++) {
      expect(await secondFactorAllows(await load(u.id), wrong)).toBe(false);
    }
    expect(await secondFactorAllows(await load(u.id), totp(u.secret, Date.now()))).toBe(false);
  });
});

describe("passwordNeedsCode", () => {
  it("is true only for a right password on an active account with MFA on", async () => {
    const u = await mfaUser();
    expect(await passwordNeedsCode(u.email, PASSWORD)).toBe(true);
    expect(await passwordNeedsCode(u.email, "Wrong-password-1")).toBe(false);
    expect(await passwordNeedsCode("nobody@example.test", PASSWORD)).toBe(false);

    const plain = await makeUser({ role: "SUPER_ADMIN", passwordHash: bcrypt.hashSync(PASSWORD, 4) });
    expect(await passwordNeedsCode(plain.email, PASSWORD)).toBe(false);

    const suspended = await mfaUser({ status: "SUSPENDED" });
    expect(await passwordNeedsCode(suspended.email, PASSWORD)).toBe(false);
  });
});

describe("MFA actions", () => {
  async function admin(extra) {
    const u = await makeUser(Object.assign({ role: "SUPER_ADMIN", passwordHash: bcrypt.hashSync(PASSWORD, 4) }, extra || {}));
    signInAs(u);
    return u;
  }

  it("refuses residents, collectors and visitors", async () => {
    for (const role of ["RESIDENT", "COLLECTOR"]) {
      const u = await makeUser({ role: role, passwordHash: bcrypt.hashSync(PASSWORD, 4) });
      signInAs(u);
      const out = await run(() => startMfaSetupAction(null, form({ adminPassword: PASSWORD })));
      expect(out.result.error).toMatch(/permission/i);
    }
    signOut();
    const visitor = await run(() => startMfaSetupAction(null, form({ adminPassword: PASSWORD })));
    expect(visitor.result.error).toMatch(/permission/i);
  });

  it("needs the right password to start", async () => {
    const u = await admin();
    const out = await run(() => startMfaSetupAction(null, form({ adminPassword: "Wrong-password-1" })));
    expect(out.result.error).toMatch(/password is incorrect/i);
    expect((await load(u._id)).mfaSecret).toBeUndefined();
  });

  it("walks through setup, keeps the secret encrypted, and turns on only after a right code", async () => {
    const u = await admin();
    const started = await run(() => startMfaSetupAction(null, form({ adminPassword: PASSWORD })));
    const secret = started.result.secret;
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(started.result.uri.indexOf("otpauth://totp/")).toBe(0);

    let saved = await load(u._id);
    expect(saved.mfaEnabled).toBe(false);
    expect(saved.mfaSecret).toBeTruthy();
    expect(saved.mfaSecret.includes(secret)).toBe(false);

    const wrong = await run(() => confirmMfaSetupAction(null, form({ code: wrongCodeFor(secret) })));
    expect(wrong.result.error).toMatch(/not correct/i);
    expect((await load(u._id)).mfaEnabled).toBe(false);

    const code = totp(secret, Date.now());
    const ok = await run(() => confirmMfaSetupAction(null, form({ code: code })));
    expect(ok.result.success).toBeTruthy();
    expect(ok.result.backupCodes).toHaveLength(8);

    saved = await load(u._id);
    expect(saved.mfaEnabled).toBe(true);
    expect(saved.mfaBackupCodes).toHaveLength(8);
    ok.result.backupCodes.forEach((c) => expect(saved.mfaBackupCodes.indexOf(c)).toBe(-1));
    expect(typeof saved.mfaLastCounter).toBe("number");
    expect(await AuditLog.countDocuments({ action: "mfa.enabled" })).toBe(1);

    const again = await run(() => confirmMfaSetupAction(null, form({ code: code })));
    expect(again.result.error).toMatch(/no setup waiting/i);
    const startAgain = await run(() => startMfaSetupAction(null, form({ adminPassword: PASSWORD })));
    expect(startAgain.result.error).toMatch(/already on/i);

    // The code used to confirm cannot be used again to turn MFA off.
    const replay = await run(() => disableMfaAction(null, form({ adminPassword: PASSWORD, code: code })));
    expect(replay.result.error).toMatch(/not correct|already used/i);
    expect((await load(u._id)).mfaEnabled).toBe(true);

    const badPassword = await run(() =>
      disableMfaAction(null, form({ adminPassword: "Wrong-password-1", code: ok.result.backupCodes[0] }))
    );
    expect(badPassword.result.error).toMatch(/password is incorrect/i);

    const off = await run(() =>
      disableMfaAction(null, form({ adminPassword: PASSWORD, code: ok.result.backupCodes[0] }))
    );
    expect(off.result.success).toBeTruthy();
    saved = await load(u._id);
    expect(saved.mfaEnabled).toBe(false);
    expect(saved.mfaSecret).toBeUndefined();
    expect(saved.mfaBackupCodes).toBeUndefined();
    expect(await AuditLog.countDocuments({ action: "mfa.disabled" })).toBe(1);
  });

  it("refuses to turn off MFA that is not on, and a confirm without a setup", async () => {
    const u = await admin();
    const off = await run(() => disableMfaAction(null, form({ adminPassword: PASSWORD, code: "123456" })));
    expect(off.result.error).toMatch(/not on/i);
    const confirm = await run(() => confirmMfaSetupAction(null, form({ code: "123456" })));
    expect(confirm.result.error).toMatch(/no setup waiting/i);
    expect((await load(u._id)).mfaEnabled).toBe(false);
  });
});
`);

// ---------------------------------------------------------------- changed files
const changes = [];

if (userDone) {
  changes.push("ALREADY  models/User.js");
} else {
  backupOnce("models/User.js");
  const eol = userSrc.includes("\r\n") ? "\r\n" : "\n";
  const add = [
    USER_ANCHOR,
    "    mfaEnabled: { type: Boolean, default: false },",
    "    mfaSecret: { type: String, select: false },",
    "    mfaBackupCodes: { type: [String], select: false, default: undefined },",
    "    mfaLastCounter: { type: Number },",
  ].join(eol);
  fs.writeFileSync("models/User.js", userSrc.replace(USER_ANCHOR, add), "utf8");
  changes.push("CHANGED  models/User.js");
}

if (authDone) {
  changes.push("ALREADY  auth.js");
} else {
  backupOnce("auth.js");
  fs.writeFileSync(
    "auth.js",
    [
      'import NextAuth from "next-auth";',
      'import Credentials from "next-auth/providers/credentials";',
      'import bcrypt from "bcryptjs";',
      'import { z } from "zod";',
      'import connectDB from "@/lib/db/connect";',
      'import User from "@/models/User";',
      'import { secondFactorAllows } from "@/services/mfa";',
      "",
      "const loginSchema = z.object({",
      "  email: z.string().trim().toLowerCase().email(),",
      "  password: z.string().min(1).max(200),",
      "  mfaCode: z.string().trim().max(32).optional(),",
      "});",
      "",
      "export const { handlers, auth, signIn, signOut } = NextAuth({",
      '  session: { strategy: "jwt", maxAge: 60 * 60 * 8 },',
      '  pages: { signIn: "/login" },',
      "  providers: [",
      "    Credentials({",
      "      credentials: { email: {}, password: {}, mfaCode: {} },",
      "      async authorize(raw) {",
      "        const parsed = loginSchema.safeParse(raw);",
      "        if (!parsed.success) return null;",
      "",
      "        await connectDB();",
      "        const user = await User.findOne({",
      "          email: parsed.data.email,",
      "          deletedAt: null,",
      '        }).select("+passwordHash +mfaSecret +mfaBackupCodes");',
      "",
      '        if (!user || user.status !== "ACTIVE") return null;',
      "",
      "        const ok = await bcrypt.compare(parsed.data.password, user.passwordHash);",
      "        if (!ok) return null;",
      "",
      "        // A person with multi-factor sign-in on needs a right, unused code. This is the real gate.",
      "        const allowed = await secondFactorAllows(user, parsed.data.mfaCode);",
      "        if (!allowed) return null;",
      "",
      "        return {",
      "          id: user._id.toString(),",
      "          name: user.name,",
      "          email: user.email,",
      "          sessionVersion: user.sessionVersion,",
      "        };",
      "      },",
      "    }),",
      "  ],",
      "  callbacks: {",
      "    jwt({ token, user }) {",
      "      if (user) {",
      "        token.id = user.id;",
      "        token.sessionVersion = user.sessionVersion;",
      "      }",
      "      return token;",
      "    },",
      "    session({ session, token }) {",
      "      session.user.id = token.id;",
      "      session.user.sessionVersion = token.sessionVersion;",
      "      return session;",
      "    },",
      "  },",
      "});",
      "",
    ].join("\n"),
    "utf8"
  );
  changes.push("CHANGED  auth.js");
}

if (adminDone) {
  changes.push("ALREADY  actions/adminAuth.js");
} else {
  backupOnce("actions/adminAuth.js");
  fs.writeFileSync(
    "actions/adminAuth.js",
    [
      '"use server";',
      "",
      'import { redirect } from "next/navigation";',
      'import { AuthError } from "next-auth";',
      'import { signIn, signOut } from "@/auth";',
      'import { ADMIN_ROLES } from "@/lib/permissions/roles";',
      'import { hit, makeKey, getClientIp } from "@/lib/security/rateLimit";',
      'import { getRoleByEmail } from "@/lib/auth/home";',
      'import { passwordNeedsCode } from "@/services/mfa";',
      "",
      "export async function adminLoginAction(prevState, formData) {",
      '  const email = String(formData.get("email") || "").trim().toLowerCase();',
      '  const password = String(formData.get("password") || "");',
      '  const mfaCode = String(formData.get("mfaCode") || "").trim();',
      '  if (!email || !password) return { error: "Please enter your email and password." };',
      "",
      "  try {",
      "    const ip = await getClientIp();",
      "    const [byEmail, byIp] = await Promise.all([",
      '      hit(makeKey("login-email", email), 10, 15 * 60),',
      '      hit(makeKey("login-ip", ip), 30, 15 * 60),',
      "    ]);",
      "    if (!byEmail.ok || !byIp.ok) {",
      '      return { error: "Too many login attempts. Please try again in 15 minutes." };',
      "    }",
      "",
      "    // Step one: a right password on an account with MFA on only asks for the code. Nobody is signed in yet.",
      "    if (!mfaCode && (await passwordNeedsCode(email, password))) {",
      "      return { needsCode: true };",
      "    }",
      "",
      "    try {",
      '      await signIn("credentials", { email, password, mfaCode, redirect: false });',
      "    } catch (err) {",
      "      if (err instanceof AuthError) {",
      "        return mfaCode",
      '          ? { error: "Incorrect email, password or code.", needsCode: true }',
      '          : { error: "Incorrect email or password." };',
      "      }",
      "      throw err;",
      "    }",
      "",
      "    const role = await getRoleByEmail(email);",
      "    if (!ADMIN_ROLES.includes(role)) {",
      "      await signOut({ redirect: false });",
      '      return { error: "Incorrect email or password." };',
      "    }",
      "  } catch (err) {",
      '    console.error("Admin login failed:", err.message);',
      '    return { error: "Sign-in is temporarily unavailable. Please try again." };',
      "  }",
      "",
      '  redirect("/admin");',
      "}",
      "",
    ].join("\n"),
    "utf8"
  );
  changes.push("CHANGED  actions/adminAuth.js");
}

if (formDone) {
  changes.push("ALREADY  components/forms/AdminLoginForm.js");
} else {
  backupOnce("components/forms/AdminLoginForm.js");
  fs.writeFileSync(
    "components/forms/AdminLoginForm.js",
    [
      '"use client";',
      "",
      'import { useActionState, startTransition } from "react";',
      'import { adminLoginAction } from "@/actions/adminAuth";',
      "",
      'const field = "min-h-11 w-full rounded-md border border-gray-300 px-3 py-2 text-sm";',
      "",
      "export default function AdminLoginForm() {",
      "  const [state, formAction, pending] = useActionState(adminLoginAction, null);",
      "",
      "  // The form is sent from here instead of through the action attribute, so the browser does not",
      "  // clear the email and password between the password step and the code step.",
      "  function onSubmit(event) {",
      "    event.preventDefault();",
      "    const data = new FormData(event.currentTarget);",
      "    startTransition(() => {",
      "      formAction(data);",
      "    });",
      "  }",
      "",
      "  return (",
      '    <form method="post" onSubmit={onSubmit} className="space-y-4">',
      "      <div>",
      '        <label htmlFor="email" className="mb-1 block text-sm font-medium">Email</label>',
      '        <input id="email" name="email" type="email" required autoComplete="email" className={field} />',
      "      </div>",
      "      <div>",
      '        <label htmlFor="password" className="mb-1 block text-sm font-medium">Password</label>',
      '        <input id="password" name="password" type="password" required autoComplete="current-password" className={field} />',
      "      </div>",
      "      {state?.needsCode && (",
      "        <div>",
      '          <label htmlFor="mfaCode" className="mb-1 block text-sm font-medium">',
      "            Code from your authenticator app, or a recovery code",
      "          </label>",
      '          <input id="mfaCode" name="mfaCode" type="text" required maxLength={32} autoComplete="one-time-code" className={field} />',
      "        </div>",
      "      )}",
      "      {state?.error && (",
      '        <p role="alert" className="rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-800">',
      "          {state.error}",
      "        </p>",
      "      )}",
      '      <button type="submit" disabled={pending}',
      '        className="min-h-11 w-full rounded-md bg-emerald-900 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-800 disabled:opacity-50">',
      '        {pending ? "Signing in..." : state?.needsCode ? "Verify and sign in" : "Sign in to Control Center"}',
      "      </button>",
      "    </form>",
      "  );",
      "}",
      "",
    ].join("\n"),
    "utf8"
  );
  changes.push("CHANGED  components/forms/AdminLoginForm.js");
}

console.log("\nChanged files:");
changes.forEach((c) => console.log(" " + c));

// ---------------------------------------------------------------- verification
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const romanUrdu = /\b(nahi|karein|banayen|ho raha|poora naam|kam az kam)\b/i;
let failed = 0;
console.log("\nVerification:");

written.forEach((f) => {
  const src = fs.readFileSync(f, "utf8");
  const code = stripComments(src);
  const issues = [];
  if (!src.trim()) issues.push("empty");
  if (romanUrdu.test(src)) issues.push("Roman Urdu present");
  if (f.startsWith("tests/") && (code.includes("mongodb" + "+srv") || code.includes(".env" + ".local"))) issues.push("tests must never reference Atlas");
  if (/console\.(log|error|info)\([^)]*secret/i.test(code)) issues.push("must never log a secret");
  if ((f.startsWith("components/") || f.startsWith("app/")) && /animate-|hover:scale|transition|gradient|dangerouslySetInnerHTML/.test(code)) {
    issues.push("animation, gradient or raw HTML is not allowed");
  }
  if (f === "actions/mfa.js") {
    if (!src.startsWith('"use server"')) issues.push("missing use server");
    if (!code.includes("ADMIN_ROLES") || !code.includes("verifyCurrentPassword")) issues.push("must check the role and the password");
  }
  if (f === "components/forms/MfaForms.js" && !src.startsWith('"use client"')) issues.push("missing use client");
  if (f === "app/admin/(panel)/security/mfa/page.js" && !code.includes("requireRole(")) issues.push("missing role check");
  if (issues.length > 0) {
    console.log(" FAIL (" + issues.join(", ") + "): " + f);
    failed++;
  } else {
    console.log(" OK: " + f);
  }
});

const checks = [
  ["models/User.js", ["mfaEnabled", "mfaSecret: { type: String, select: false }", "mfaBackupCodes"]],
  ["auth.js", ["secondFactorAllows", "+passwordHash", "bcrypt.compare", "mfaCode"]],
  ["actions/adminAuth.js", ["passwordNeedsCode", "ADMIN_ROLES", "signOut", "hit("]],
  ["components/forms/AdminLoginForm.js", ["mfaCode", "needsCode", "startTransition"]],
];
checks.forEach((c) => {
  const src = fs.readFileSync(c[0], "utf8");
  const gone = c[1].filter((part) => !src.includes(part));
  if (gone.length > 0) {
    console.log(" FAIL (missing " + gone.join(", ") + "): " + c[0]);
    failed++;
  } else {
    console.log(" OK: " + c[0]);
  }
});

if (failed > 0) {
  console.error("\nFAILED: " + failed + " item(s) need attention. Old versions are in " + backupDir);
  process.exit(1);
}
console.log("\nALL OK: " + written.length + " new files and " + changes.length + " changed files checked.");
console.log("Old versions are in " + backupDir + ". Next: the two test commands, then node scripts/verify-all.js");