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
