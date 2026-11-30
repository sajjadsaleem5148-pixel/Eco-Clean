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
