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
