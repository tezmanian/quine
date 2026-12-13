import settings from "./settings.json";
import transfer from "./transfer.json";
import ga from "./ga.json";
import projects from "./projects.json";
import workers from "./workers.json";
import board from "./board.json";
import access from "./access.json";
import common from "./common.json";
import net from "./net.json";
import plugins from "./plugins.json";
import autoMerge from "./autoMerge.json";
import clarification from "./clarification.json";
import system from "./system.json";
import usage from "./usage.json";
import queue from "./queue.json";
import agents from "./agents.json";
import skills from "./skills.json";
import cockpit from "./cockpit.json";
import members from "./members.json";
import systemPause from "./systemPause.json";
import mcp from "./mcp.json";
import notifications from "./notifications.json";
import palette from "./palette.json";
import audit from "./audit.json";
import changes from "./changes.json";
import task from "./task.json";
import preview from "./preview.json";
import { mergeAreas } from "../../i18n/merge";

/** Englischer Katalog: die Bereichsdateien in diesem Ordner, zusammengeführt. Neue Bereichsdatei hier eintragen (und in der anderen Sprache). */
export const AREAS = { settings, transfer, ga, projects, workers, board, access, common, net, plugins, autoMerge, clarification, system, usage, queue, agents, skills, members, cockpit, systemPause, mcp, notifications, audit, palette, task, preview, changes };

export default mergeAreas(AREAS);
