import Link from "next/link";
import { ChatForm } from "@/components/chat-form";
import { listProjects } from "@/lib/api";

export const dynamic = "force-dynamic";

export default async function ChatPage({ searchParams }: { searchParams: Promise<{ projectId?: string }> }) {
  const [projects, params] = await Promise.all([listProjects(), searchParams]);
  return (
    <div className="max-w-2xl space-y-4">
      <h1 className="text-2xl font-semibold">Aufgabe senden</h1>
      {projects.length === 0 ? (
        <p className="text-muted-foreground">
          Es gibt noch kein Projekt. <Link href="/projects" className="underline">Zuerst ein Projekt anlegen.</Link>
        </p>
      ) : (
        <ChatForm projects={projects} selected={params.projectId} />
      )}
    </div>
  );
}
