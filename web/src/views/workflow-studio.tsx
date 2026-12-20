import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Handle, MarkerType, Position, ReactFlow,
  ReactFlowProvider, useEdgesState, useNodesState, useReactFlow,
  type Connection, type Edge, type NodeProps, type NodeTypes,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import './workflow-studio.css';
import {
  LEAD_HANDOFF_TEMPLATE, PROVIDERS, ROLES, agentNode, buildPromptPreview, canConnect, handoff, initialWorkflow,
  loadWorkflow, planRehearsal, saveWorkflow,
  type AgentData, type AgentNode, type Provider, type RehearsalStep, type Role,
} from '../workflow-model';

const ROLE_ICONS: Record<Role, string> = { lead: '◇', coder: '‹›', reviewer: '≡' };
const DEFAULT_EDGE = {
  markerEnd: { type: MarkerType.ArrowClosed, color: '#586465', width: 17, height: 17 },
  interactionWidth: 26,
};
const FIT = { padding: '30px' as const, maxZoom: 1.15 };

function titleOf(node: AgentNode) {
  return node.data.title.trim() || ROLES[node.data.role].title;
}

function AgentCard({ data, selected }: NodeProps<AgentNode>) {
  return (
    <article className="wf-node" data-role={data.role} data-selected={selected} data-status={data.status}>
      <Handle type="target" position={Position.Left} aria-label="接收上游交接" />
      <div className="wf-node-main">
        <span className="wf-role-symbol" aria-hidden="true">{ROLE_ICONS[data.role]}</span>
        <div>
          <strong>{data.title.trim() || ROLES[data.role].title}</strong>
          <span>{ROLES[data.role].description}</span>
        </div>
      </div>
      <footer>
        <span>{data.provider}</span>
        <span className="wf-node-state">{data.status === 'done' ? '完成' : data.status === 'running' ? '演练中' : selected ? '已选中' : ''}</span>
      </footer>
      <Handle type="source" position={Position.Right} aria-label="交给下游节点" />
    </article>
  );
}

const NODE_TYPES = { agent: AgentCard } satisfies NodeTypes;

function readDraft() {
  try {
    return { graph: loadWorkflow(window.localStorage), warning: '' };
  } catch {
    return { graph: initialWorkflow(), warning: '无法读取本地草稿，已打开示例工作流。' };
  }
}

type Rehearsal = { steps: RehearsalStep[]; done: number; stopped: boolean };
type InspectorTab = 'node' | 'run';
type CopyState = 'idle' | 'copied' | 'failed';

function fallbackCopy(text: string): boolean {
  const focused = document.activeElement;
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.left = '-9999px';
  document.body.appendChild(area);
  area.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  }
}

function Studio() {
  const [draft] = useState(readDraft);
  const [nodes, setNodes, onNodesChange] = useNodesState(draft.graph.nodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState(draft.graph.edges);
  const [nodeId, setNodeId] = useState<string | null>(draft.graph.nodes[0]?.id ?? null);
  const [tab, setTab] = useState<InspectorTab>('node');
  const [compactView, setCompactView] = useState<'canvas' | 'editor'>('canvas');
  const [destination, setDestination] = useState('');
  const [zoom, setZoom] = useState(1);
  const [warning, setWarning] = useState(draft.warning);
  const [storageAvailable, setStorageAvailable] = useState(true);
  const [run, setRun] = useState<Rehearsal | null>(null);
  const [copyState, setCopyState] = useState<CopyState>('idle');
  const flow = useReactFlow<AgentNode, Edge>();
  const active = nodes.find((node) => node.id === nodeId);
  const running = run !== null && !run.stopped && run.done < run.steps.length;
  const preview = useMemo(
    () => active && active.data.role === 'coder' ? buildPromptPreview(active, nodes, edges) : null,
    [active, edges, nodes],
  );

  useEffect(() => {
    try {
      saveWorkflow(window.localStorage, { nodes, edges });
    } catch {
      setStorageAvailable(false);
    }
  }, [nodes, edges]);

  useEffect(() => {
    if (!run || !running) return;
    const timer = window.setTimeout(() => {
      setRun((current) => current && { ...current, done: current.done + 1 });
    }, 660);
    return () => window.clearTimeout(timer);
  }, [run, running]);

  useEffect(() => {
    setCopyState('idle');
  }, [nodeId, preview?.complete]);

  useEffect(() => {
    if (copyState !== 'copied') return;
    const timer = window.setTimeout(() => setCopyState('idle'), 2400);
    return () => window.clearTimeout(timer);
  }, [copyState]);

  const visibleNodes = useMemo(() => {
    const done = new Set(run?.steps.slice(0, run.done).map((step) => step.id));
    const currentId = running ? run?.steps[run.done]?.id : undefined;
    return nodes.map((node) => ({
      ...node,
      ariaLabel: `${titleOf(node)} · ${node.data.provider}`,
      selected: node.id === nodeId,
      data: {
        ...node.data,
        status: done.has(node.id) ? 'done' as const : currentId === node.id ? 'running' as const : undefined,
      },
    }));
  }, [nodeId, nodes, run, running]);

  const visibleEdges = useMemo(() => {
    const currentId = running ? run?.steps[run.done]?.id : undefined;
    return edges.map((edge) => {
      const source = nodes.find((node) => node.id === edge.source);
      const target = nodes.find((node) => node.id === edge.target);
      return {
        ...edge,
        ariaLabel: source && target ? `${titleOf(source)} 交接给 ${titleOf(target)}` : undefined,
        label: source?.data.role === 'lead' && target?.data.role === 'coder' ? '任务单' : undefined,
        animated: edge.target === currentId,
      };
    });
  }, [edges, nodes, run, running]);

  function openEditor() {
    setCompactView('editor');
    requestAnimationFrame(() => document.getElementById('workflow-editor-title')?.focus());
  }

  function selectNode(id: string | null) {
    setNodeId(id);
    setDestination('');
    setTab('node');
  }

  function openNode(id: string) {
    selectNode(id);
    openEditor();
  }

  function changeNode(data: Partial<AgentData>) {
    setNodes((previous) => previous.map((node) =>
      node.id === nodeId ? { ...node, data: { ...node.data, ...data } } : node,
    ));
    setRun(null);
  }

  function addAgent(role: Role) {
    const offset = nodes.at(-1)?.position;
    const next = agentNode(crypto.randomUUID(), role,
      offset ? { x: offset.x + 300, y: offset.y + (nodes.length % 2 === 0 ? 95 : -95) } : { x: 0, y: 0 });
    setNodes((previous) => [...previous, next]);
    selectNode(next.id);
    setWarning('');
    setRun(null);
    void flow.setCenter(next.position.x + 106, next.position.y + 56, { zoom: Math.max(zoom, 0.8) });
  }

  function removeAgent() {
    if (!active) return;
    setNodes((previous) => previous.filter((node) => node.id !== active.id));
    setEdges((previous) => previous.filter((edge) => edge.source !== active.id && edge.target !== active.id));
    selectNode(null);
    setWarning('');
    setRun(null);
  }

  function connect({ source, target }: Pick<Connection, 'source' | 'target'>) {
    if (!source || !target || !canConnect(edges, source, target)) return;
    setEdges((previous) => canConnect(previous, source, target) ? [...previous, handoff(source, target)] : previous);
    setDestination('');
    setWarning('');
    setRun(null);
  }

  function rehearse() {
    try {
      const steps = planRehearsal({ nodes, edges });
      setRun({ steps, done: 0, stopped: false });
      setTab('run');
      openEditor();
      setWarning('');
    } catch (error) {
      setWarning(error instanceof Error ? error.message : String(error));
    }
  }

  async function copyCompleteInput() {
    if (!preview?.ready || preview.complete === '') return;
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(preview.complete);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (!copied) copied = fallbackCopy(preview.complete);
    setCopyState(copied ? 'copied' : 'failed');
  }

  const targets = active ? nodes.filter((item) => canConnect(edges, active.id, item.id)) : [];
  const outgoing = active ? edges.filter((edge) => edge.source === active.id) : [];
  const downstreamCoders = nodes.filter((node) => node.data.role === 'coder' && outgoing.some((edge) => edge.target === node.id));
  const missingLeads = preview?.handoffs.filter((block) => block.content.trim() === '') ?? [];

  return (
    <div className="wf-studio" data-view={compactView}>
      <header className="wf-header">
        <div className="wf-breadcrumb">
          <Link to="/" className="wf-brand" aria-label="返回星枢"><span aria-hidden="true" />星枢</Link>
          <span className="wf-divider" aria-hidden="true">/</span>
          <h1>Agent 工作流</h1>
        </div>
        <div className="wf-header-actions">
          <span className="wf-save-state" role="status" data-unavailable={!storageAvailable}>{storageAvailable ? '保存在此浏览器' : '草稿无法保存'}</span>
          {running
            ? <button className="wf-run-button" type="button" onClick={() => setRun((current) => current && { ...current, stopped: true })}><span aria-hidden="true">■</span> 停止演练</button>
            : <button className="wf-run-button" type="button" onClick={rehearse}><span aria-hidden="true">▶</span> 开始演练</button>}
        </div>
      </header>

      <div className="wf-view-switch" role="group" aria-label="工作流视图">
        <button type="button" aria-pressed={compactView === 'canvas'} onClick={() => setCompactView('canvas')}>流程图</button>
        <button type="button" aria-pressed={compactView === 'editor' && tab === 'node'} onClick={() => { setTab('node'); openEditor(); }}>提示词</button>
        <button type="button" aria-pressed={compactView === 'editor' && tab === 'run'} onClick={() => { setTab('run'); openEditor(); }}>演练记录</button>
      </div>
      {warning && <p className="wf-warning" role="alert">{warning}</p>}
      <main className="wf-layout">
        <section className="wf-workspace" aria-labelledby="workflow-canvas-title">
          <div className="wf-canvas-header">
            <div><h2 id="workflow-canvas-title">流程图</h2><p>{nodes.length} 个节点 · {edges.length} 条连接</p></div>
            <details className="wf-node-menu">
              <summary>＋ 添加节点</summary>
              <div className="wf-role-list">
                {(Object.keys(ROLES) as Role[]).map((role) => (
                  <button className="wf-role-button" data-role={role} key={role} type="button" disabled={running}
                    onClick={(event) => {
                      const menu = event.currentTarget.closest('details');
                      menu?.removeAttribute('open');
                      menu?.querySelector('summary')?.focus();
                      addAgent(role);
                    }} aria-label={`添加 ${ROLES[role].title} 节点`}>
                    <span className="wf-role-symbol" aria-hidden="true">{ROLE_ICONS[role]}</span>
                    <span><strong>{ROLES[role].title}</strong><small>{ROLES[role].description}</small></span>
                  </button>
                ))}
              </div>
            </details>
          </div>
          <div className="wf-canvas" onKeyDown={(event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            const target = event.target instanceof HTMLElement ? event.target : null;
            if (target?.matches('.react-flow__node') && target.dataset.id) {
              event.preventDefault();
              openNode(target.dataset.id);
            }
          }}>
            <ReactFlow
              nodes={visibleNodes}
              edges={visibleEdges}
              nodeTypes={NODE_TYPES}
              defaultEdgeOptions={DEFAULT_EDGE}
              onNodesChange={onNodesChange}
              onEdgesChange={onEdgesChange}
              onEdgesDelete={() => setRun(null)}
              onNodesDelete={(removed) => {
                if (removed.some((node) => node.id === nodeId)) selectNode(null);
                setRun(null);
              }}
              onNodeClick={(_, node) => openNode(node.id)}
              onNodeDragStart={(_, node) => selectNode(node.id)}
              onEdgeClick={() => selectNode(null)}
              onPaneClick={() => selectNode(null)}
              onConnect={connect}
              isValidConnection={({ source, target }) => !!source && !!target && canConnect(edges, source, target)}
              onMove={(_, viewport) => setZoom(viewport.zoom)}
              nodesDraggable={!running}
              nodesConnectable={!running}
              zoomOnScroll={false}
              nodeDragThreshold={4}
              deleteKeyCode={running ? null : 'Delete'}
              minZoom={0.26}
              maxZoom={1.8}
              fitView
              fitViewOptions={FIT}
              proOptions={{ hideAttribution: true }}
            />
            {nodes.length === 0 && <p className="wf-empty-canvas">点「添加节点」开始搭建流程。</p>}
            <div className="wf-zoom" aria-label="画布缩放">
              <button type="button" aria-label="缩小" onClick={() => void flow.zoomOut()}>−</button>
              <output>{Math.round(zoom * 100)}%</output>
              <button type="button" aria-label="放大" onClick={() => void flow.zoomIn()}>＋</button>
              <button type="button" className="wf-fit" onClick={() => void flow.fitView(FIT)}>适应画布</button>
            </div>
          </div>
          {nodes.length > 0 && <div className="wf-canvas-footer">
            <div className="wf-outline-heading"><h3>节点</h3><span>拖动节点两侧的圆点建立连接</span></div>
            <div className="wf-outline" role="group" aria-label="选择节点">
              {nodes.map((node) => (
                <button type="button" key={node.id} data-role={node.data.role} aria-pressed={nodeId === node.id}
                  onClick={() => openNode(node.id)}>
                  <span className="wf-role-symbol" aria-hidden="true">{ROLE_ICONS[node.data.role]}</span>
                  <strong>{titleOf(node)}</strong><small>{node.data.provider}</small>
                  <span className="wf-row-arrow" aria-hidden="true">›</span>
                </button>
              ))}
            </div>
          </div>}
        </section>

        <aside className="wf-inspector" id="workflow-editor" aria-label="提示词编辑和演练记录">
          <div className="wf-tabs">
            <button type="button" aria-pressed={tab === 'node'} onClick={() => setTab('node')}>提示词</button>
            <button type="button" aria-pressed={tab === 'run'} onClick={() => setTab('run')}>演练记录</button>
          </div>
          {tab === 'node' && (active ? (
            <div className="wf-inspector-body" key={active.id}>
              <div className="wf-inspector-title" data-role={active.data.role}>
                <span className="wf-role-symbol" aria-hidden="true">{ROLE_ICONS[active.data.role]}</span>
                <div><h2 id="workflow-editor-title" tabIndex={-1}>{titleOf(active)}</h2><p>{active.data.provider} · {ROLES[active.data.role].description}</p></div>
              </div>
              <fieldset className="wf-fields" disabled={running}>
                {preview ? (
                  <section className="wf-preview" aria-label="Coder 提示词预览">
                    <header className="wf-prompt-heading">
                      <h3>完整提示词</h3>
                      <button className="wf-primary" type="button" data-testid="wf-copy-input" data-copied={copyState === 'copied'}
                        disabled={!preview.ready} onClick={() => void copyCompleteInput()}>
                        {copyState === 'copied' ? '已复制' : '复制提示词'}
                      </button>
                    </header>
                    {preview.handoffs.length > 0 && <p className="wf-preview-order">
                      <span>{preview.own.title} 自己的提示词</span><span aria-hidden="true">＋</span>
                      {preview.handoffs.length === 1 ? `${preview.handoffs[0].title} 的任务单` : `${preview.handoffs.length} 份 Lead 任务单`}
                    </p>}
                    {preview.ready ? (
                      <pre tabIndex={0} aria-label="合成后的完整输入" data-testid="wf-complete-input">{preview.complete}</pre>
                    ) : (
                      <div className="wf-next-step">
                        {preview.missingOwn && <p>展开「提示词组成」，填写 {preview.own.title} 的提示词。</p>}
                        {preview.handoffs.length === 0 && <p>在流程图上连接一个 Lead，将任务单交给 {preview.own.title}。</p>}
                        {missingLeads.map((block) => (
                          <button type="button" className="wf-text-action" key={block.nodeId} onClick={() => openNode(block.nodeId)}>
                            填写 {block.title} 的任务单 →
                          </button>
                        ))}
                      </div>
                    )}
                    <p className="wf-copy-feedback" role="status" data-state={copyState}>
                      {copyState === 'copied' ? '完整提示词已复制。'
                        : copyState === 'failed' ? '复制失败，请选中文字手动复制。' : ''}
                    </p>
                    <details className="wf-disclosure">
                      <summary>提示词组成</summary>
                      <div className="wf-disclosure-body">
                        <label>{preview.own.title} 自己的提示词
                          <textarea aria-label={`${preview.own.title} 自己的提示词`} rows={4} value={active.data.prompt}
                            onChange={(event) => changeNode({ prompt: event.target.value })} />
                        </label>
                        {preview.handoffs.map((block) => (
                          <div className="wf-source" key={block.nodeId}>
                            <div><strong>{block.title} 的任务单 <small>· {block.provider}</small></strong>
                              <button type="button" className="wf-text-action" onClick={() => openNode(block.nodeId)}>编辑任务单</button>
                            </div>
                            {block.content.trim() && <pre tabIndex={0} data-testid={`wf-handoff-preview-${block.nodeId}`}>{block.content}</pre>}
                          </div>
                        ))}
                      </div>
                    </details>
                  </section>
                ) : active.data.role === 'lead' ? (
                  <section className="wf-task" aria-label="Lead 任务单">
                    <label className="wf-task-label" htmlFor="wf-task-text">交接任务单</label>
                    <textarea id="wf-task-text" value={active.data.handoff} rows={12} placeholder={LEAD_HANDOFF_TEMPLATE}
                      aria-label="Lead 交接文本" data-testid="wf-lead-handoff"
                      onChange={(event) => changeNode({ handoff: event.target.value })} />
                    {downstreamCoders.length > 0 ? <div className="wf-task-actions">
                      {downstreamCoders.map((coder, index) => <button className={index === 0 ? 'wf-primary' : 'wf-run-button'} key={coder.id} type="button" onClick={() => openNode(coder.id)}>
                        <span className="wf-preview-link-label">查看 {titleOf(coder)} 的提示词</span><span aria-hidden="true">→</span>
                      </button>)}
                    </div> : <p className="wf-next-step">连接一个 Coder，将这份任务单加入它的完整提示词。</p>}
                  </section>
                ) : (
                  <label>任务提示词<textarea value={active.data.prompt} rows={5} onChange={(event) => changeNode({ prompt: event.target.value })} /></label>
                )}
                <details className="wf-disclosure">
                  <summary>节点设置</summary>
                  <div className="wf-disclosure-body">
                    <label>节点名称<input value={active.data.title} maxLength={48} onChange={(event) => changeNode({ title: event.target.value })} /></label>
                    <label>执行器<select value={active.data.provider} onChange={(event) => changeNode({ provider: event.target.value as Provider })}>
                      {PROVIDERS.map((provider) => <option key={provider}>{provider}</option>)}
                    </select></label>
                    {active.data.role === 'lead' && <label>Lead 自己的提示词<textarea value={active.data.prompt} rows={4} onChange={(event) => changeNode({ prompt: event.target.value })} /></label>}
                    <div className="wf-outgoing">
                      <h3>交接给</h3>
                      {outgoing.length === 0 && <p>还没有下游节点。</p>}
                      {outgoing.map((edge) => {
                        const next = nodes.find((node) => node.id === edge.target);
                        return <div className="wf-handoff-row" key={edge.id}>
                          <span>{next ? next.data.title.trim() || ROLES[next.data.role].title : edge.target}</span>
                          <button type="button" aria-label="移除交接" onClick={() => {
                            setEdges((previous) => previous.filter((item) => item.id !== edge.id));
                            setRun(null);
                          }}>×</button>
                        </div>;
                      })}
                      {targets.length > 0 && <form className="wf-add-handoff" onSubmit={(event) => {
                        event.preventDefault();
                        connect({ source: active.id, target: destination });
                      }}>
                        <select aria-label="下游节点" value={destination} onChange={(event) => setDestination(event.target.value)}>
                          <option value="">选择下游节点</option>
                          {targets.map((node) => <option value={node.id} key={node.id}>{node.data.title.trim() || ROLES[node.data.role].title}</option>)}
                        </select>
                        <button type="submit" disabled={destination === ''}>连接</button>
                      </form>}
                    </div>
                    <button className="wf-remove" type="button" onClick={removeAgent}>删除节点</button>
                  </div>
                </details>
              </fieldset>
            </div>
          ) : <div className="wf-inspector-body"><h2 id="workflow-editor-title" tabIndex={-1}>选择节点</h2><p className="wf-inspector-empty">从流程图选择一个节点，查看或编辑它的提示词。</p></div>)}
          {tab === 'run' && <section className="wf-inspector-body wf-run-log" aria-label="演练结果">
            <h2 id="workflow-editor-title" tabIndex={-1}>演练记录</h2>
            <p>使用模拟输出验证交接顺序。</p>
            {run ? <>
              <p className="wf-run-summary" role="status">
                {run.stopped ? '已停止' : running ? '正在演练' : '演练完成'} · {run.done}/{run.steps.length}
              </p>
              <ol>
                {run.steps.map((step, index) => (
                  <li key={step.id} data-stage={index < run.done ? 'done' : index === run.done && running ? 'running' : 'waiting'}>
                    <details>
                      <summary><span>{step.title}<small>{step.provider}</small></span>
                        <span>{index < run.done ? '完成' : index === run.done && running ? '处理中' : '待运行'}</span>
                      </summary>
                      <div className="wf-step-detail">
                        <strong>任务提示词</strong><p>{step.prompt}</p>
                        {step.inputs.length > 0 && <><strong>收到的交接</strong><ul>{step.inputs.map((input, i) => <li key={i}>{input}</li>)}</ul></>}
                        {index < run.done && <><strong>演练输出</strong><p>{step.output}</p></>}
                      </div>
                    </details>
                  </li>
                ))}
              </ol>
            </> : <p>开始演练后查看各节点的输入和输出。</p>}
          </section>}
        </aside>
      </main>
    </div>
  );
}

export default function WorkflowStudio() {
  return <ReactFlowProvider><Studio /></ReactFlowProvider>;
}
