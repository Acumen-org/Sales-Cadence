import { Suspense } from 'react';
import { PageSkeleton, TasksSkeleton } from '@/components/skeletons';
import { TASKS_FRAME, TasksScreen, type TasksSearch } from '@/components/tasks/tasks-screen';

/**
 * Tasks: CRM and cold work in one list, with no tag on the rows (cold outreach D2), so Home's links
 * always land on the item. Cold outreach no longer has a Tasks tab of its own (owner, 9 Nov 2026);
 * an old `?audience=cold` link simply opens this list.
 *
 * The screen sits inside its own Suspense boundary so a click on Tasks answers at once: the address
 * changes and the page's shape shows while its reads run. The boundary is in the page, never a
 * loading file (the note on the Activity page says why). A filter or a tab on the page itself keeps
 * the list on screen until the new one is ready: only arriving from elsewhere shows the shape.
 */
export default function TasksPage({ searchParams }: { searchParams: Promise<TasksSearch> }) {
  return (
    <Suspense fallback={<PageSkeleton className={TASKS_FRAME}><TasksSkeleton /></PageSkeleton>}>
      <TasksContent searchParams={searchParams} />
    </Suspense>
  );
}

async function TasksContent({ searchParams }: { searchParams: Promise<TasksSearch> }) {
  return <TasksScreen sp={await searchParams} audience="all" basePath="/tasks" />;
}
