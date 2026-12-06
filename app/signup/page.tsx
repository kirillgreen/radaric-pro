import { SignupForm } from "@/components/auth/signup-form"
import { isSelfHosted } from "@/lib/self-hosted"

// RAD-293: read the same conditionals lib/auth.ts uses to register providers,
// at REQUEST time, and hand them to the client form.
export const dynamic = "force-dynamic"

export default async function SignupPage() {
  return (
    <SignupForm
      oauth={{
        google: Boolean(process.env.GOOGLE_CLIENT_ID),
        apple: Boolean(process.env.APPLE_ID),
      }}
      // Every hosted account starts with the signup trial (lib/trial.ts); a
      // self-hosted install has no billing to try.
      trial={!isSelfHosted()}
    />
  )
}
