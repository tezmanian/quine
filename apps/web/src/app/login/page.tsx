import { LoginForm } from "@/components/login-form";

export const dynamic = "force-dynamic";

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  const { next } = await searchParams;
  return (
    <div className="max-w-sm space-y-4">
      <h1 className="text-2xl font-semibold">Anmelden</h1>
      <LoginForm next={next ?? "/"} />
    </div>
  );
}
