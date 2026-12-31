/** 项目侧栏分组。界面和守护进程共用，不依赖 Node。分组最多两层。 */

export const PROJECT_GROUP_NAME_MAX = 40;
export const PROJECT_ALIAS_MAX = 40;
export const PROJECT_GROUP_MAX_DEPTH = 2;

export interface ProjectItemNode {
  type: "project";
  path: string;
  /** 侧栏等处显示的名称；空则用目录名。只影响展示，不改变目录。 */
  alias?: string;
}

export interface ProjectGroupNode {
  type: "group";
  id: string;
  name: string;
  children: ProjectTreeNode[];
}

export type ProjectTreeNode = ProjectItemNode | ProjectGroupNode;

export interface ProjectGroupRef {
  id: string;
  name: string;
  parentId?: string;
  depth: number;
  /** 展示用路径，例如「工作 / 前端」。 */
  label: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function newProjectGroupId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

export function normalizeGroupName(name: string): string {
  return name.trim().replace(/\s+/g, " ");
}

export function assertGroupName(name: string): string {
  const next = normalizeGroupName(name);
  if (!next) throw new Error("分组名称不能为空");
  if (next.length > PROJECT_GROUP_NAME_MAX) throw new Error(`分组名称最多 ${PROJECT_GROUP_NAME_MAX} 个字符`);
  return next;
}

export function normalizeProjectAlias(alias: string): string {
  return alias.trim().replace(/\s+/g, " ");
}

/** 空别名表示恢复目录名。 */
export function assertProjectAlias(alias: string): string {
  const next = normalizeProjectAlias(alias);
  if (next.length > PROJECT_ALIAS_MAX) throw new Error(`项目别名最多 ${PROJECT_ALIAS_MAX} 个字符`);
  return next;
}

export function projectBasename(dir: string): string {
  return dir.split("/").filter(Boolean).pop() ?? dir;
}

function projectItem(path: string, alias?: string): ProjectItemNode {
  const next = alias ? assertProjectAlias(alias) : "";
  return next ? { type: "project", path, alias: next } : { type: "project", path };
}

export function cloneProjectTree(tree: ProjectTreeNode[]): ProjectTreeNode[] {
  return tree.map((node) =>
    node.type === "project" ? projectItem(node.path, node.alias) : { type: "group", id: node.id, name: node.name, children: cloneProjectTree(node.children) },
  );
}

export function listProjectPaths(tree: ProjectTreeNode[]): string[] {
  const paths: string[] = [];
  const walk = (nodes: ProjectTreeNode[]) => {
    for (const node of nodes) {
      if (node.type === "project") paths.push(node.path);
      else walk(node.children);
    }
  };
  walk(tree);
  return paths;
}

export function listProjectGroups(tree: ProjectTreeNode[]): ProjectGroupRef[] {
  const groups: ProjectGroupRef[] = [];
  const walk = (nodes: ProjectTreeNode[], parentId: string | undefined, depth: number, prefix: string) => {
    for (const node of nodes) {
      if (node.type !== "group") continue;
      const label = prefix ? `${prefix} / ${node.name}` : node.name;
      groups.push({ id: node.id, name: node.name, parentId, depth, label });
      walk(node.children, node.id, depth + 1, label);
    }
  };
  walk(tree, undefined, 1, "");
  return groups;
}

export function findProjectGroup(tree: ProjectTreeNode[], id: string): ProjectGroupNode | undefined {
  for (const node of tree) {
    if (node.type !== "group") continue;
    if (node.id === id) return node;
    const nested = findProjectGroup(node.children, id);
    if (nested) return nested;
  }
  return undefined;
}

export function groupIdOfProject(tree: ProjectTreeNode[], path: string): string | undefined {
  const walk = (nodes: ProjectTreeNode[], groupId?: string): string | null | undefined => {
    for (const node of nodes) {
      if (node.type === "project" && node.path === path) return groupId ?? null;
      if (node.type === "group") {
        const found = walk(node.children, node.id);
        if (found !== undefined) return found;
      }
    }
    return undefined;
  };
  const found = walk(tree);
  return found ? found : undefined;
}

export function groupLabelOfProject(tree: ProjectTreeNode[], path: string): string {
  const id = groupIdOfProject(tree, path);
  return id ? (listProjectGroups(tree).find((item) => item.id === id)?.label ?? "") : "";
}

function siblingNames(nodes: ProjectTreeNode[], exceptId?: string): Set<string> {
  return new Set(nodes.filter((node): node is ProjectGroupNode => node.type === "group" && node.id !== exceptId).map((node) => node.name));
}

function parentChildren(tree: ProjectTreeNode[], parentId?: string): ProjectTreeNode[] {
  if (!parentId) return tree;
  const parent = findProjectGroup(tree, parentId);
  if (!parent) throw new Error("找不到上级分组");
  return parent.children;
}

function groupDepth(tree: ProjectTreeNode[], id: string): number {
  const found = listProjectGroups(tree).find((item) => item.id === id);
  if (!found) throw new Error("找不到分组");
  return found.depth;
}

function detachNode(nodes: ProjectTreeNode[], match: (node: ProjectTreeNode) => boolean): { tree: ProjectTreeNode[]; taken?: ProjectTreeNode } {
  const next: ProjectTreeNode[] = [];
  let taken: ProjectTreeNode | undefined;
  for (const node of nodes) {
    if (!taken && match(node)) {
      taken = node;
      continue;
    }
    if (node.type === "group") {
      const nested = detachNode(node.children, match);
      if (nested.taken) taken = nested.taken;
      next.push({ ...node, children: nested.tree });
    } else next.push(node);
  }
  return { tree: next, taken };
}

function insertInto(tree: ProjectTreeNode[], parentId: string | undefined, node: ProjectTreeNode): ProjectTreeNode[] {
  if (!parentId) return [...tree, node];
  let inserted = false;
  const walk = (nodes: ProjectTreeNode[]): ProjectTreeNode[] =>
    nodes.map((item) => {
      if (item.type !== "group") return item;
      if (item.id === parentId) {
        inserted = true;
        return { ...item, children: [...item.children, node] };
      }
      return { ...item, children: walk(item.children) };
    });
  const next = walk(tree);
  if (!inserted) throw new Error("找不到上级分组");
  return next;
}

/** 丢掉无效节点，并按项目列表补齐、去重。repair 时把超过两层的分组提升到允许的位置。 */
export function parseProjectTree(raw: unknown, workspaces: string[], repair = false): ProjectTreeNode[] {
  const allowed = new Set(workspaces);
  const seenProjects = new Set<string>();
  const seenGroups = new Set<string>();

  const parseNodes = (value: unknown, depth: number): ProjectTreeNode[] => {
    if (!Array.isArray(value)) {
      if (repair) return [];
      throw new Error("项目分组无效");
    }
    const nodes: ProjectTreeNode[] = [];
    for (const item of value) {
      if (!isRecord(item) || (item.type !== "project" && item.type !== "group")) {
        if (repair) continue;
        throw new Error("项目分组无效");
      }
      if (item.type === "project") {
        if (typeof item.path !== "string" || !item.path) {
          if (repair) continue;
          throw new Error("项目分组里的路径无效");
        }
        if (!allowed.has(item.path) || seenProjects.has(item.path)) {
          if (repair) continue;
          throw new Error(allowed.has(item.path) ? "同一项目不能出现在多个分组里" : "分组里包含未添加的项目");
        }
        seenProjects.add(item.path);
        const alias = typeof item.alias === "string" ? normalizeProjectAlias(item.alias) : "";
        if (alias.length > PROJECT_ALIAS_MAX) {
          if (!repair) throw new Error(`项目别名最多 ${PROJECT_ALIAS_MAX} 个字符`);
          nodes.push(projectItem(item.path, alias.slice(0, PROJECT_ALIAS_MAX)));
        } else nodes.push(projectItem(item.path, alias));
        continue;
      }
      const name = typeof item.name === "string" ? normalizeGroupName(item.name) : "";
      const id = typeof item.id === "string" && item.id ? item.id : repair ? newProjectGroupId() : "";
      if (!id || !name || name.length > PROJECT_GROUP_NAME_MAX) {
        if (repair) continue;
        throw new Error(!name ? "分组名称不能为空" : "分组无效");
      }
      if (seenGroups.has(id)) {
        if (repair) continue;
        throw new Error("分组编号重复");
      }
      if (depth > PROJECT_GROUP_MAX_DEPTH) {
        if (!repair) throw new Error("分组最多嵌套两层");
        seenGroups.add(id);
        nodes.push(...parseNodes(item.children, depth));
        continue;
      }
      seenGroups.add(id);
      const children = parseNodes(item.children ?? [], depth + 1);
      if (siblingNames(nodes).has(name)) {
        if (!repair) throw new Error(`同一层已有分组「${name}」`);
        nodes.push({ type: "group", id, name: uniqueName(name, siblingNames(nodes)), children });
      } else nodes.push({ type: "group", id, name, children });
    }
    return nodes;
  };

  const tree = parseNodes(raw ?? [], 1);
  for (const path of workspaces) {
    if (!seenProjects.has(path)) tree.push({ type: "project", path });
  }
  return tree;
}

function uniqueName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) return name;
  for (let i = 2; i < 1000; i++) {
    const next = `${name} ${i}`.slice(0, PROJECT_GROUP_NAME_MAX);
    if (!taken.has(next)) return next;
  }
  return `${name} ${newProjectGroupId().slice(0, 6)}`;
}

export function syncProjectTree(tree: unknown, workspaces: string[]): ProjectTreeNode[] {
  return parseProjectTree(tree, workspaces, true);
}

export function validateProjectTree(tree: unknown, workspaces: string[]): ProjectTreeNode[] {
  return parseProjectTree(tree, workspaces, false);
}

export function addProjectGroup(tree: ProjectTreeNode[], name: string, parentId?: string, id = newProjectGroupId()): ProjectTreeNode[] {
  const nextName = assertGroupName(name);
  if (parentId && groupDepth(tree, parentId) >= PROJECT_GROUP_MAX_DEPTH) throw new Error("分组最多嵌套两层");
  const siblings = parentChildren(tree, parentId);
  if (siblingNames(siblings).has(nextName)) throw new Error(`同一层已有分组「${nextName}」`);
  if (findProjectGroup(tree, id)) throw new Error("分组编号重复");
  return insertInto(cloneProjectTree(tree), parentId, { type: "group", id, name: nextName, children: [] });
}

export function renameProjectGroup(tree: ProjectTreeNode[], id: string, name: string): ProjectTreeNode[] {
  const nextName = assertGroupName(name);
  const group = findProjectGroup(tree, id);
  if (!group) throw new Error("找不到分组");
  const parentId = listProjectGroups(tree).find((item) => item.id === id)?.parentId;
  if (siblingNames(parentChildren(tree, parentId), id).has(nextName)) throw new Error(`同一层已有分组「${nextName}」`);
  const walk = (nodes: ProjectTreeNode[]): ProjectTreeNode[] =>
    nodes.map((node) => (node.type === "group" ? { ...node, name: node.id === id ? nextName : node.name, children: walk(node.children) } : node));
  return walk(cloneProjectTree(tree));
}

/** 解散分组：里面的项目和子分组提升到原来的位置。 */
export function removeProjectGroup(tree: ProjectTreeNode[], id: string): ProjectTreeNode[] {
  if (!findProjectGroup(tree, id)) throw new Error("找不到分组");
  const replace = (nodes: ProjectTreeNode[]): ProjectTreeNode[] =>
    nodes.flatMap((node) => {
      if (node.type === "group" && node.id === id) return cloneProjectTree(node.children);
      if (node.type === "group") return [{ ...node, children: replace(node.children) }];
      return [projectItem(node.path, node.alias)];
    });
  return replace(cloneProjectTree(tree));
}

export function moveProjectToGroup(tree: ProjectTreeNode[], path: string, groupId?: string): ProjectTreeNode[] {
  if (groupId && !findProjectGroup(tree, groupId)) throw new Error("找不到分组");
  const detached = detachNode(cloneProjectTree(tree), (node) => node.type === "project" && node.path === path);
  const item = detached.taken ?? { type: "project" as const, path };
  return insertInto(detached.tree, groupId, item);
}

export function insertProject(tree: ProjectTreeNode[], path: string, groupId?: string): ProjectTreeNode[] {
  if (listProjectPaths(tree).includes(path)) return moveProjectToGroup(tree, path, groupId);
  return insertInto(cloneProjectTree(tree), groupId, { type: "project", path });
}

export function findProjectItem(tree: ProjectTreeNode[], path: string): ProjectItemNode | undefined {
  for (const node of tree) {
    if (node.type === "project" && node.path === path) return node;
    if (node.type === "group") {
      const nested = findProjectItem(node.children, path);
      if (nested) return nested;
    }
  }
  return undefined;
}

export function projectAliasOf(tree: ProjectTreeNode[], path: string): string {
  return findProjectItem(tree, path)?.alias ?? "";
}

export function projectDisplayName(tree: ProjectTreeNode[], path: string): string {
  return projectAliasOf(tree, path) || projectBasename(path);
}

export function setProjectAlias(tree: ProjectTreeNode[], path: string, alias: string): ProjectTreeNode[] {
  if (!findProjectItem(tree, path)) throw new Error("找不到项目");
  const nextAlias = assertProjectAlias(alias);
  const walk = (nodes: ProjectTreeNode[]): ProjectTreeNode[] =>
    nodes.map((node) => {
      if (node.type === "project") return node.path === path ? projectItem(node.path, nextAlias) : projectItem(node.path, node.alias);
      return { ...node, children: walk(node.children) };
    });
  return walk(cloneProjectTree(tree));
}

export function moveGroupToParent(tree: ProjectTreeNode[], id: string, parentId?: string): ProjectTreeNode[] {
  const group = findProjectGroup(tree, id);
  if (!group) throw new Error("找不到分组");
  if (parentId === id) throw new Error("不能把分组移到自己里面");
  if (parentId) {
    const parent = findProjectGroup(tree, parentId);
    if (!parent) throw new Error("找不到上级分组");
    if (findProjectGroup(group.children, parentId)) throw new Error("不能把分组移到自己的子分组里");
    const parentDepth = groupDepth(tree, parentId);
    const extra = group.children.some((child) => child.type === "group") ? 1 : 0;
    if (parentDepth + 1 + extra > PROJECT_GROUP_MAX_DEPTH) throw new Error("分组最多嵌套两层");
  }
  const siblings = parentChildren(tree, parentId).filter((node) => !(node.type === "group" && node.id === id));
  if (siblingNames(siblings).has(group.name)) throw new Error(`同一层已有分组「${group.name}」`);
  const detached = detachNode(cloneProjectTree(tree), (node) => node.type === "group" && node.id === id);
  if (!detached.taken || detached.taken.type !== "group") throw new Error("找不到分组");
  return insertInto(detached.tree, parentId, detached.taken);
}

/** 按名称、编号或「上级 / 名称」查找分组。 */
export function resolveProjectGroup(tree: ProjectTreeNode[], query: string): ProjectGroupRef {
  const text = query.trim();
  if (!text) throw new Error("请指定分组");
  const groups = listProjectGroups(tree);
  const byId = groups.find((item) => item.id === text);
  if (byId) return byId;
  const byLabel = groups.filter((item) => item.label === text);
  if (byLabel.length === 1) return byLabel[0]!;
  const byName = groups.filter((item) => item.name === text);
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) throw new Error(`有多个分组叫「${text}」，请写成 上级 / 名称`);
  throw new Error(`找不到分组「${text}」`);
}
