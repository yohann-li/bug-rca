import type { AnalysisRepository } from '../analysis/analysis.types';
export interface RcaConfigPort {
  get<T = unknown>(key: string): T | undefined;
  get<T>(key: string, fallback: T): T;
}

export interface RcaGitPort {
  createBundle(repository: AnalysisRepository, output: string): Promise<void>;
}
