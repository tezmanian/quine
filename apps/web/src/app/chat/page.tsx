import Link from "next/link";
import { ChatForm } from "@/components/chat-form";
import { NoPermission } from "@/components/no-permission";
import { listProjects } from "@/lib/api";
import { currentUser } from "@/lib/current";
import { can } from "@/lib/permissions";

export const dynamic = "force-dynamic";

export default async function ChatPage({ searchParams }: { searchParams: Promise<{ projectId?: string }> }) {
  const [projects, params, current] = await Promise.all([listProjects(), searchParams, currentUser()]);
  // Zuerst die Rolle: Ein Betrachter bekommt den Hinweis, auch wenn es noch kein Projekt gibt.
  const allowed = can(current.me?.role, "createTask");
  return (
    <div className="max-w-2xl space-y-4">
      <h1 className="text-2xl font-semibold">Aufgabe senden</h1>
      {!allowed ? (
        <NoPermission action="createTask" what="das Senden von Aufgaben" />
      ) : projects.length === 0 ? (
        <p className="text-muted-foreground">
          Es gibt noch kein Projekt. <Link href="/projects" className="underline">Zuerst ein Projekt anlegen.</Link>
        </p>
      ) : (
        <ChatForm projects={projects} selected={params.projectId} />
      )}
    </div>
  );
}
