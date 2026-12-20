import type { Edge, Node } from '@xyflow/react';

export const PROVIDERS = ['Codex', 'Claude Code'] as const;
export const LEAD_HANDOFF_TEMPLATE = [
  '目标：',
  '允许修改范围：',
  '验收命令：',
  '限制条件：',
].join('\n');

export const ROLES = {
  lead: {
    title: 'Lead',
    description: '拆解任务与验收标准',
    provider: 'Codex',
    prompt: '读懂任务目标，明确改动范围、交付物和验收标准。将完整任务提示词交给 Coder。',
    handoff: LEAD_HANDOFF_TEMPLATE,
  },
  coder: {
    title: 'Coder',
    description: '实现并提交验证证据',
    provider: 'Claude Code',
    prompt: '在独立工作树按收到的任务提示词实现。交付受测提交、命令、退出码与待验证项。',
    handoff: '',
  },
  reviewer: {
    title: 'Reviewer',
    description: '独立复核交付证据',
    provider: 'Codex',
    prompt: '复核收到的交付，逐项比对验收标准并列出阻塞项。',
    handoff: '',
  },
} as const;

export type Provider = typeof PROVIDERS[number];
export type Role = keyof typeof ROLES;
export type AgentData = {
  role: Role;
  title: string;
  provider: Provider;
  prompt: string;
  handoff: string;
  status?: 'running' | 'done';
};
export type AgentNode = Node<AgentData, 'agent'>;
export type Workflow = { nodes: AgentNode[]; edges: Edge[] };
export type RehearsalStep = {
  id: string;
  title: string;
  provider: Provider;
  prompt: string;
  inputs: string[];
  output: string;
};

/** Fixed order of the two sources in the complete input: own prompt first, then inbound handoffs. */
export const PROMPT_ORDER = ['own', 'handoff'] as const;

export type PromptBlock = {
  kind: typeof PROMPT_ORDER[number];
  nodeId: string;
  role: Role;
  title: string;
  provider: Provider;
  content: string;
};

export type PromptPreview = {
  own: PromptBlock;
  handoffs: PromptBlock[];
  ready: boolean;
  missingOwn: boolean;
  complete: string;
};

export const STORAGE_KEY = 'starhelm.workflow-draft.v1';

export function agentNode(id: string, role: Role, position: AgentNode['position']): AgentNode {
  const { title, provider, prompt, handoff } = ROLES[role];
  return { id, type: 'agent', position, data: { role, title, provider, prompt, handoff } };
}

function nodeTitle(node: AgentNode): string {
  return node.data.title.trim() || ROLES[node.data.role].title;
}

function promptBlock(kind: PromptBlock['kind'], node: AgentNode): PromptBlock {
  return {
    kind,
    nodeId: node.id,
    role: node.data.role,
    title: nodeTitle(node),
    provider: node.data.provider,
    content: kind === 'own' ? node.data.prompt : node.data.handoff,
  };
}

function renderBlock(block: PromptBlock): string {
  const label = block.kind === 'own' ? '自己的提示词' : '交接文本';
  return `【${block.title} · ${label}】\n${block.content}`;
}

/**
 * Builds the preview shown on a node without calling any model.
 *
 * The complete input always uses PROMPT_ORDER: the node's own prompt first,
 * then handoffs from connected Leads, ordered as they appear in the node list so
 * the result does not depend on the edge creation order. Each source text is
 * kept verbatim, including blank lines, indentation and trailing spaces.
 */
export function buildPromptPreview(target: AgentNode, nodes: readonly AgentNode[], edges: readonly Edge[]): PromptPreview {
  const canvasIndex = new Map(nodes.map((node, index) => [node.id, index]));
  const handoffs = edges
    .filter((edge) => edge.target === target.id)
    .map((edge) => nodes.find((node) => node.id === edge.source))
    .filter((node): node is AgentNode => node !== undefined && node.data.role === 'lead')
    .sort((a, b) => (canvasIndex.get(a.id)! - canvasIndex.get(b.id)!) || a.id.localeCompare(b.id))
    .map((node) => promptBlock('handoff', node));
  const own = promptBlock('own', target);
  const missingOwn = own.content.trim() === '';
  const ready = !missingOwn && handoffs.length > 0 && handoffs.every((block) => block.content.trim() !== '');

  const blocks: PromptBlock[] = [];
  for (const kind of PROMPT_ORDER) {
    if (kind === 'own') blocks.push(own);
    else blocks.push(...handoffs);
  }

  return {
    own,
    handoffs,
    ready,
    missingOwn,
    complete: ready ? blocks.map(renderBlock).join('\n\n') : '',
  };
}

export function handoff(source: string, target: string): Edge {
  return { id: JSON.stringify([source, target]), source, target, type: 'smoothstep' };
}

export function initialWorkflow(): Workflow {
  return {
    nodes: [
      agentNode('lead', 'lead', { x: 0, y: 0 }),
      agentNode('coder', 'coder', { x: 315, y: 0 }),
    ],
    edges: [handoff('lead', 'coder')],
  };
}

export function saveWorkflow(storage: Storage, { nodes, edges }: Workflow): void {
  storage.setItem(STORAGE_KEY, JSON.stringify({
    nodes: nodes.map(({ id, position, data }) => ({
      id, position, data: {
        role: data.role, title: data.title, provider: data.provider, prompt: data.prompt, handoff: data.handoff,
      },
    })),
    edges: edges.map(({ source, target }) => ({ source, target })),
  }));
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function loadWorkflow(storage: Storage): Workflow {
  const raw = storage.getItem(STORAGE_KEY);
  if (raw === null) return initialWorkflow();
  const saved: unknown = JSON.parse(raw);
  if (!record(saved) || !Array.isArray(saved.nodes) || !Array.isArray(saved.edges)) {
    throw new Error('无法读取画布草稿');
  }

  const nodes: AgentNode[] = [];
  const ids = new Set<string>();
  for (const node of saved.nodes as unknown[]) {
    if (!record(node) || typeof node.id !== 'string' || ids.has(node.id) ||
        !record(node.position) || typeof node.position.x !== 'number' || typeof node.position.y !== 'number' ||
        !Number.isFinite(node.position.x) || !Number.isFinite(node.position.y) || !record(node.data)) {
      throw new Error('画布草稿包含无效节点');
    }
    const { role, provider, title, prompt, handoff } = node.data;
    if ((role !== 'lead' && role !== 'coder' && role !== 'reviewer') ||
        (provider !== 'Codex' && provider !== 'Claude Code') || typeof title !== 'string' || typeof prompt !== 'string' ||
        (handoff !== undefined && typeof handoff !== 'string')) {
      throw new Error('画布草稿包含无效配置');
    }
    ids.add(node.id);
    nodes.push({ id: node.id, type: 'agent', position: { x: node.position.x, y: node.position.y },
      data: { role, provider, title, prompt, handoff: handoff ?? ROLES[role].handoff } });
  }

  const edges: Edge[] = [];
  for (const edge of saved.edges as unknown[]) {
    if (!record(edge) || typeof edge.source !== 'string' || typeof edge.target !== 'string' ||
        !ids.has(edge.source) || !ids.has(edge.target) || !canConnect(edges, edge.source, edge.target)) {
      throw new Error('画布草稿包含无效连线');
    }
    edges.push(handoff(edge.source, edge.target));
  }
  return { nodes, edges };
}

export function canConnect(edges: readonly Edge[], source: string, target: string): boolean {
  if (edges.some((edge) => edge.source === source && edge.target === target)) return false;
  const visited = new Set<string>();
  const pending = [target];
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (id === source) return false;
    if (visited.has(id)) continue;
    visited.add(id);
    for (const edge of edges) {
      if (edge.source === id) pending.push(edge.target);
    }
  }
  return true;
}

export function planRehearsal({ nodes, edges }: Workflow): RehearsalStep[] {
  if (nodes.length === 0) throw new Error('请先添加一个 Agent 节点。');

  const steps = new Map<string, RehearsalStep>();
  const remaining = new Set(nodes);
  while (remaining.size > 0) {
    const ready = [...remaining].filter((node) =>
      edges.every((edge) => edge.target !== node.id || steps.has(edge.source)),
    );
    if (ready.length === 0) throw new Error('请检查连线，确保节点能按依赖顺序运行。');

    for (const node of ready) {
      const { title, role, provider, prompt } = node.data;
      if (prompt.trim() === '') throw new Error(`请填写 ${title.trim() || ROLES[role].title} 的任务提示词。`);
      const displayName = title.trim() || ROLES[role].title;
      const inputs = edges.filter((edge) => edge.target === node.id).map((edge) => steps.get(edge.source)!.output);
      steps.set(node.id, {
        id: node.id, title: displayName, provider, prompt, inputs,
        output: `${displayName} 已完成交接（模拟）。`,
      });
      remaining.delete(node);
    }
  }
  return [...steps.values()];
}
