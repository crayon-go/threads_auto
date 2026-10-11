'use client'

import { useCallback } from 'react'
import { useDashboardStatus } from './dashboard-status'
import type { JobSnapshot } from '@/lib/services/studio-snapshot'

export function useStudioStatus() {
  const read = useDashboardStatus()
  return useCallback((ids: number[], signal?: AbortSignal) => read<JobSnapshot[]>('studio', signal, ids), [read])
}

export function useStudioJobStatus() {
  const read = useStudioStatus()
  return useCallback(async (id: number) => (await read([id]))[0] ?? null, [read])
}
