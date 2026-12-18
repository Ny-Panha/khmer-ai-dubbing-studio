import React from 'react';
import { useJobQueue } from '../components/dashboard/useJobQueue';
import { JobQueueContext, setLatestJobQueueSnapshot } from './jobQueueStore';

export function JobQueueProvider({ children, isAnyJobViewOpen }) {
  const jobQueue = useJobQueue({ enabled: Boolean(isAnyJobViewOpen) });
  setLatestJobQueueSnapshot(jobQueue);
  return (
    <JobQueueContext.Provider value={jobQueue}>
      {children}
    </JobQueueContext.Provider>
  );
}

