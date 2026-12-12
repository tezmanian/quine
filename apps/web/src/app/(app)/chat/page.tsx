import Link from "next/link";
import { ChatForm } from "@/components/chat-form";
import { NoPermission } from "@/components/no-permission";
import { getT } from "@/i18n/server";
import { listProjects } from "@/lib/api";
import { currentUser } from "@/lib/current";
import { can } from "@/lib/permissions";

export const dynamic = "force-dynamic";

export default async function ChatPage({ searchParams }: { searchParams: Promise<{ projectId?: string }> }) {
  const [projects, params, current, { t }] = await Promise.all([listProjects(), searchParams, currentUser(), getT()]);
  // Zuerst die Rolle: Ein Betrachter bekommt den Hinweis, auch wenn es noch kein Projekt gibt.
  const allowed = projects.length === 0 ? can(current.me, "createTask") : projects.some((p) => can(current.me, "createTask", p.id));
  return (
    <div className="max-w-2xl space-y-4">
      <h1 className="text-2xl font-semibold">{t("ga.chat.title")}</h1>
      {!allowed ? (
        <NoPermission action="createTask" what={t("ga.chat.permissionWhat")} />
      ) : projects.length === 0 ? (
        <p className="text-muted-foreground">
          {t("ga.chat.noProject")}<Link href="/projects" className="underline">{t("ga.chat.createProject")}</Link>
        </p>
      ) : (
        <ChatForm projects={projects} selected={params.projectId} />
      )}
    </div>
  );
}
