import { z } from 'zod';
import type { QueryInput } from '@mote/agent';
import type { QueryResult } from '@mote/shared';
import {
  CLIMATE_ACTIVITY_CATEGORIES,
  CLIMATE_WEATHERS,
  DEFAULT_CLIMATE_ACTIVITY_MIX,
  type ClimateActivityItem,
  type ClimateActivityMix,
  type ClimateWeather,
} from '@mote/shared/climate-map';
import type { DayContextSnapshot } from './store.js';

export interface ClimateModelSynthesis {
  weather: ClimateWeather;
  keyword: string;
  energy: number | null;
  pressure: number | null;
  summary: string;
  highlight: string | null;
  activityMix: ClimateActivityMix;
  activities: ClimateActivityItem[];
}

export type ClimateModelRunner = (input: {
  date: string;
  timeZone: string;
  locale: string;
  context: DayContextSnapshot;
  ownerNote?: string;
  executionLane?: 'interactive' | 'background';
  modelProfileId?: string;
  evidenceIds?: readonly string[];
  signal: AbortSignal;
}) => Promise<ClimateModelSynthesis>;

const synthesisSchema = z.object({
  weather: z.enum(CLIMATE_WEATHERS),
  keyword: z.string().trim().min(1).max(16),
  energy: z.number().min(0).max(100).nullable(),
  pressure: z.number().min(0).max(100).nullable(),
  summary: z.string().trim().max(240),
  highlight: z.string().trim().max(100).nullable().optional(),
  activityMix: z.object({
    create: z.number().min(0).max(100),
    collab: z.number().min(0).max(100),
    life: z.number().min(0).max(100),
    chores: z.number().min(0).max(100),
  }).optional(),
  activities: z.array(z.object({
    time: z.string().trim().max(16),
    category: z.enum(CLIMATE_ACTIVITY_CATEGORIES),
    title: z.string().trim().min(1).max(120),
  })).max(8).optional(),
});

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new Error('Model did not return a JSON object');
  }
  return JSON.parse(candidate.slice(start, end + 1));
}

function parseSynthesis(raw: string, evidenceCount: number): z.infer<typeof synthesisSchema> {
  const parsed = synthesisSchema.parse(extractJsonObject(raw));
  if (evidenceCount > 0 && parsed.weather === 'blank') {
    throw new Error('blank is only valid when evidenceCount is zero; use steady for ordinary days without a clear emotional signal');
  }
  return parsed;
}

export function buildClimatePrompt(input: {
  date: string;
  timeZone: string;
  locale: string;
  context: DayContextSnapshot;
  ownerNote?: string;
}): string {
  const lines = input.context.promptLines.join('\n');
  const noteBlock = input.ownerNote ? `\nOwner's own note for this day (highest priority): ${input.ownerNote}\n` : '';
  return [
    `Synthesize a concise, warm, second-person personal Climate Map snapshot for ${input.date} (time zone: ${input.timeZone}).`,
    `Write natural text fields (keyword, summary, highlight, activity titles) in locale "${input.locale}".`,
    '',
    'Choose exactly one weather value:',
    '- flow: deep focus, creative momentum, clear progress',
    '- bright: joyful, upbeat, rewarding highlights',
    '- calm: restful, relaxed, recharging',
    '- steady: real life/work/study/code/meeting evidence with no clear emotional high or low; give an objective, gentle routine summary',
    '- tense: overloaded, fragmented by meetings, high stress or urgent firefighting',
    '- drained: low energy, tired, recovering from fatigue',
    '- blank: only when there is genuinely zero evidence or the owner manually cleared the day',
    '',
    'HONESTY RULE: When evidence exists but emotions are neutral or unclear, choose steady. Never invent happiness, anxiety, or other emotions, and never use blank for a day with evidence.',
    '',
    'TIME ATTRIBUTION RULE:',
    '- Items tagged `[added on this date, original event date unknown]` were imported or added on this day without a verified occurrence date; you may note organizing/importing files if relevant, but NEVER treat their historical contents as events that happened on this day.',
    '',
    'Return ONLY a JSON object with this shape:',
    '{',
    '  "weather": "flow|bright|calm|steady|tense|drained|blank",',
    '  "keyword": "short 1-4 word/char theme label",',
    '  "energy": 0-100 integer or null when blank,',
    '  "pressure": 0-100 integer representing schedule/workload pressure or null when blank,',
    '  "summary": "one concrete, calm sentence summarizing the day (<= 80 chars for CJK or <= 160 chars for Latin)",',
    '  "highlight": "optional short highlight phrase, or null",',
    '  "activityMix": { "create": int, "collab": int, "life": int, "chores": int },',
    '  "activities": [{ "time": "HH:MM", "category": "create|collab|life|chores", "title": "what happened" }]',
    '}',
    noteBlock,
    'Records for this day:',
    lines,
  ].join('\n');
}

export function createQueryAgentClimateRunner(
  queryAgent: (input: QueryInput, operation?: 'query' | 'insight', moduleId?: string) => Promise<QueryResult>,
): ClimateModelRunner {
  return async ({ date, timeZone, locale, context, ownerNote, executionLane, modelProfileId, evidenceIds, signal }) => {
    const question = buildClimatePrompt({ date, timeZone, locale, context, ownerNote });
    const result = await queryAgent(
      {
        question,
        timeZone,
        signal,
        executionLane: executionLane ?? 'interactive',
        ...(modelProfileId ? { modelProfileId } : {}),
        ...(evidenceIds?.length ? { evidenceIds: [...evidenceIds] } : {}),
        hostRetrieval: 'none',
        hostToolSelection: [],
        responseMode: 'other',
        structuredAnswer: {
          allowBare: true,
          instructions: 'Return ONLY one bare JSON object matching {weather, keyword, energy, pressure, summary, highlight, activityMix, activities} with no Markdown prose.',
        },
        validateOutput: answer => {
          try {
            parseSynthesis(answer.answer, context.totalEvidenceCount);
          } catch (error) {
            return {
              code: 'climate_map_invalid_json',
              feedback: `Return ONLY a valid JSON object matching {weather, keyword, energy, pressure, summary, highlight, activityMix, activities}. ${error instanceof Error ? error.message : ''}`,
            };
          }
        },
      },
      'insight',
      'insights',
    );
    const parsed = parseSynthesis(result.answer, context.totalEvidenceCount);
    return {
      weather: parsed.weather,
      keyword: parsed.keyword,
      energy: parsed.weather === 'blank' ? null : parsed.energy,
      pressure: parsed.weather === 'blank' ? null : parsed.pressure,
      summary: parsed.summary,
      highlight: parsed.highlight ?? null,
      activityMix: parsed.activityMix ?? { ...DEFAULT_CLIMATE_ACTIVITY_MIX },
      activities: parsed.activities ?? [],
    };
  };
}
