/** The fields we read from GitHub's REST responses. Everything else is left out on purpose. */

export interface ApiUser {
  id: number;
  login: string;
}

export interface ApiRepo {
  id: number;
  full_name: string;
  created_at: string;
  private: boolean;
  fork: boolean;
  archived: boolean;
  default_branch: string;
  description: string | null;
  homepage: string | null;
  topics?: string[];
  pushed_at: string | null;
  stargazers_count: number;
  forks_count: number;
  open_issues_count: number;
  size: number;
  permissions?: { push?: boolean; admin?: boolean };
}

export interface ApiTrafficDay {
  timestamp: string;
  count: number;
  uniques: number;
}

export interface ApiReferrer {
  referrer: string;
  count: number;
  uniques: number;
}

export interface ApiPath {
  path: string;
  title: string;
  count: number;
  uniques: number;
}

export interface ApiWorkflow {
  id: number;
  name: string;
  path: string;
  state: string;
}

export interface ApiRun {
  id: number;
  workflow_id: number;
  name: string | null;
  head_branch: string | null;
  head_sha: string;
  event: string;
  status: string | null;
  conclusion: string | null;
  run_attempt?: number;
  created_at: string;
  run_started_at?: string | null;
  updated_at: string;
  html_url: string;
}
