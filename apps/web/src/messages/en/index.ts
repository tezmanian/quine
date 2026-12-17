import access from "./access.json";
import agentSecrets from "./agentSecrets.json";
import agents from "./agents.json";
import analyzer from "./analyzer.json";
import audit from "./audit.json";
import autoMerge from "./autoMerge.json";
import automations from "./automations.json";
import board from "./board.json";
import changes from "./changes.json";
import chat from "./chat.json";
import clarification from "./clarification.json";
import cockpit from "./cockpit.json";
import common from "./common.json";
import ga from "./ga.json";
import mcp from "./mcp.json";
import members from "./members.json";
import net from "./net.json";
import notifications from "./notifications.json";
import palette from "./palette.json";
import plugins from "./plugins.json";
import preview from "./preview.json";
import projects from "./projects.json";
import quality from "./quality.json";
import queue from "./queue.json";
import repos from "./repos.json";
import settings from "./settings.json";
import skills from "./skills.json";
import split from "./split.json";
import system from "./system.json";
import systemPause from "./systemPause.json";
import task from "./task.json";
import transfer from "./transfer.json";
import usage from "./usage.json";
import workers from "./workers.json";
import { mergeAreas } from "../../i18n/merge";

/** Englischer Katalog: die Bereichsdateien in diesem Ordner, zusammengeführt. Neue Bereichsdatei: eine Importzeile oben und eine Zeile in `AREAS`, beides alphabetisch (je Sprache). */
export const AREAS = {
  access,
  agentSecrets,
  agents,
  analyzer,
  audit,
  autoMerge,
  automations,
  board,
  changes,
  chat,
  clarification,
  cockpit,
  common,
  ga,
  mcp,
  members,
  net,
  notifications,
  palette,
  plugins,
  preview,
  projects,
  quality,
  queue,
  repos,
  settings,
  skills,
  split,
  system,
  systemPause,
  task,
  transfer,
  usage,
  workers,
};
export default mergeAreas(AREAS);
