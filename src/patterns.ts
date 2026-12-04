import { WorkforceError } from './errors.js';
import type { CommandContext, Interval, WorkAssignment } from './model.js';
import { expandWorkPattern } from './planning.js';
import { configResource, insert } from './resources.js';
import type { Runner } from './session.js';
export function patternResource(runner: Runner) {
  return {
    ...configResource(runner, 'patterns'),
    async preview(input: {
      readonly id: string;
      readonly window: Interval;
      readonly state?: 'draft' | 'published';
    }) {
      const pattern = await runner.session().get('patterns', input.id);
      return expandWorkPattern(pattern, input.window, input.state ?? 'draft');
    },
    materialize(
      input: CommandContext & {
        readonly id: string;
        readonly expectedRevision: number;
        readonly window: Interval;
        readonly state?: 'draft' | 'published';
      },
    ) {
      return runner.run('patterns.materialize', input, async (session) => {
        const pattern = await session.get('patterns', input.id);
        if (pattern.revision !== input.expectedRevision)
          throw new WorkforceError('REVISION_CONFLICT', 'Pattern revision changed.');
        const values = expandWorkPattern(pattern, input.window, input.state ?? 'draft');
        const assignments: WorkAssignment[] = [];
        let createdCount = 0;
        for (const value of values) {
          const existing = await session.optional('assignments', value.id);
          if (existing) {
            if (existing.patternId !== pattern.id || existing.occurrenceKey !== value.occurrenceKey)
              throw new WorkforceError(
                'REVISION_CONFLICT',
                'Occurrence identity belongs to another assignment.',
              );
            assignments.push(existing);
          } else {
            assignments.push(await insert(session, 'assignments', value));
            createdCount++;
          }
        }
        return { assignments, createdCount, existingCount: assignments.length - createdCount };
      });
    },
  };
}
