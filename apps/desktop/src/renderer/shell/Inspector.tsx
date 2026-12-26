// The right-hand inspector (KAI-087 region, KAI-091 lane 3): the selected
// task's details, like Focus Queue's task details popover. The queue rail
// publishes the selected task (queue/selection.ts): the card the user last
// clicked, else the task of the open agent. Read-only apart from the context
// button (the plan heads that tree, KAI-112), which go through WorkbenchIntents. Children, when given,
// replace the details. KAI-130 QChat port: a Details · Chat switch shows the task's own
// orchestrator chat (Focus Queue's per-task chat) in place of the details.
import { useContext, useState, type ReactNode } from "react";
import { BridgeContext, type KairosBridge } from "../bridge.js";
import { QChatPanel } from "../qchat/QChatPanel.js";
import { formatStateAge, joinDisplayParts } from "@kairos/domain/format-status";
import { offHere } from "@kairos/domain/platform-features";
import type { ListModel, ListState } from "../load.js";
import { useListState, useNow } from "../hooks.js";
import { useWorkbenchIntents } from "../workbench/intents.js";
import { useQueueSelection } from "../queue/selection.js";
import { agentsDone, formatTimestamp, statusLabel, taskHandle, taskPriority } from "../queue/queue-view.js";
import { agentTitle } from "../queue/AgentRow.js";
import { IconFolder } from "../queue/icons.js";

export function Inspector(props: { title?: string; children?: ReactNode }) {
  const selection = useQueueSelection();
  const bridge = useContext(BridgeContext);
  // The switch stays where the user left it as the selection moves between tasks.
  const [pane, setPane] = useState<"details" | "chat">("details");
  const task = props.children === undefined && selection.model !== null && selection.taskId !== null;
  const chats = task && bridge !== null && offHere("orchestrator_chat") === null; // KWB-18
  const chat = chats && pane === "chat";
  return (
    <div className={`inspector${chat ? " chat" : ""}`}>
      {chats ? (
        <div className="inspector-switch" role="tablist" aria-label="Task details or chat">
          <button type="button" role="tab" aria-selected={!chat} className={chat ? "" : "on"} onClick={() => setPane("details")}>Details</button>
          <button type="button" role="tab" aria-selected={chat} className={chat ? "on" : ""} title="This task's orchestrator chat" onClick={() => setPane("chat")}>Chat</button>
        </div>
      ) : <h3>{props.title ?? "Details"}</h3>}
      {props.children ?? (selection.model !== null && selection.taskId !== null
        ? (chat ? <TaskChat model={selection.model} taskId={selection.taskId} bridge={bridge!} /> : <TaskInspector model={selection.model} taskId={selection.taskId} />)
        : <p className="muted">Select a task to see its details here.</p>)}
    </div>
  );
}

/** The selected task's orchestrator chat (kairosd conversation task:KEY). */
function TaskChat(props: { model: ListModel; taskId: string; bridge: KairosBridge }) {
  const state = useListState(props.model);
  const task = findTask(state, props.taskId);
  if (task === null) return <p className="muted">That task is no longer in this project's queue.</p>;
  if (typeof task.key !== "string" || task.key === "") return <p className="muted">This task has no key yet, so it has no chat.</p>;
  return (
    <div className="inspector-chat">
      <div className="inspector-chat-task" title={task.title}><span className="fq-key">{task.key}</span> {task.title}</div>
      <QChatPanel key={task.key} bridge={props.bridge} target={{ kind: "task", key: task.key }} />
    </div>
  );
}

function findTask(state: ListState, taskId: string) {
  return state.tasks.find((t) => t.task_id === taskId) ?? state.closedTasks?.find((t) => t.task_id === taskId) ?? null;
}

function TaskInspector(props: { model: ListModel; taskId: string }) {
  const state = useListState(props.model);
  const intents = useWorkbenchIntents();
  const now = useNow();
  const task = findTask(state, props.taskId);
  if (task === null) return <p className="muted">That task is no longer in this project's queue.</p>;
  const handle = taskHandle(task);
  const priority = taskPriority(task);
  const agents = task.agents ?? [];
  const { done, total } = agentsDone(agents);
  return (
    <div className="inspector-task">
      <div className="inspector-title">{task.title}</div>
      <div className="inspector-badges">
        <span className={`fq-key priority-${priority}`}>{handle}</span>
        <span className={`inspector-badge priority-${priority}`}>{priority}</span>
        <span className={`inspector-badge status-${task.status}`}>{statusLabel(task.status)}</span>
        {task.pinned === true ? <span className="inspector-badge">pinned</span> : null}
      </div>
      {task.summary != null && task.summary !== "" ? <p className="inspector-summary">{task.summary}</p> : <p className="muted">No summary yet.</p>}
      <div className="inspector-actions">
        <button type="button" onClick={() => intents.openFiles({ kind: "task", task_id: task.task_id }, `${handle} context`)}><IconFolder /> View Context</button>
      </div>
      <h4>{total > 0 ? joinDisplayParts(["Agents", `${done}/${total} done`]) : "Agents"}</h4>
      {agents.length === 0 ? <p className="muted">No agents yet.</p> : (
        <ul className="inspector-agents">
          {agents.map((agent) => (
            <li key={agent.agent_id}>
              <button type="button" className="inspector-agent" onClick={() => intents.openAgent(agent.agent_id)} title="Open this agent's terminal">
                <span className="inspector-agent-title">{agentTitle(agent, { title: task.title, summary: task.summary ?? null, agentCount: agents.length })}</span>
                <span className="muted">{agent.status == null ? "status unknown" : formatStateAge(agent.status, now, agent.attention)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <h4>Details</h4>
      <dl>
        <dt>Task ID</dt><dd className="mono">{task.task_id}</dd>
        <dt>Revision</dt><dd>{task.revision}</dd>
        <dt>Created</dt><dd>{formatTimestamp(task.created_at)}</dd>
        <dt>Updated</dt><dd>{formatTimestamp(task.updated_at)}</dd>
      </dl>
    </div>
  );
}
