export interface SourceReference {
  id: string;
  name: string;
  path: string;
  kind: "file" | "folder";
}

export interface AgentSource extends SourceReference {
  scope: "project" | "conversation";
}
