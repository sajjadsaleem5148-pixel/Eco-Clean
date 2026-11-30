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
