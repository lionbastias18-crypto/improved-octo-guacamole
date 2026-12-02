export interface ProjectMeta {
  id: string;
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
  fileCount: number;
  totalBytes: number;
}

export interface EditPreview {
  id: string;
  projectId: string;
  path: string;
  content: string;
  baseHash: string;
  createdAt: number;
}
