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
