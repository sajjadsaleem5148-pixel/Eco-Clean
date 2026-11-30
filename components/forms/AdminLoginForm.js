"use client";

import { useActionState, startTransition } from "react";
import { adminLoginAction } from "@/actions/adminAuth";

const field = "min-h-11 w-full rounded-md border border-gray-300 px-3 py-2 text-sm";

export default function AdminLoginForm() {
  const [state, formAction, pending] = useActionState(adminLoginAction, null);

  // The form is sent from here instead of through the action attribute, so the browser does not
  // clear the email and password between the password step and the code step.
  function onSubmit(event) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    startTransition(() => {
      formAction(data);
    });
  }

  return (
    <form method="post" onSubmit={onSubmit} className="space-y-4">
      <div>
        <label htmlFor="email" className="mb-1 block text-sm font-medium">Email</label>
        <input id="email" name="email" type="email" required autoComplete="email" className={field} />
      </div>
      <div>
        <label htmlFor="password" className="mb-1 block text-sm font-medium">Password</label>
        <input id="password" name="password" type="password" required autoComplete="current-password" className={field} />
      </div>
      {state?.needsCode && (
        <div>
          <label htmlFor="mfaCode" className="mb-1 block text-sm font-medium">
            Code from your authenticator app, or a recovery code
          </label>
          <input id="mfaCode" name="mfaCode" type="text" required maxLength={32} autoComplete="one-time-code" className={field} />
        </div>
      )}
      {state?.error && (
        <p role="alert" className="rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          {state.error}
        </p>
      )}
      <button type="submit" disabled={pending}
        className="min-h-11 w-full rounded-md bg-emerald-900 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-800 disabled:opacity-50">
        {pending ? "Signing in..." : state?.needsCode ? "Verify and sign in" : "Sign in to Control Center"}
      </button>
    </form>
  );
}
