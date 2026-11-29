import type {QueryInput} from '../query-contracts.js';
import {defaultTaskRegistry, type PreparedTask, type TaskRegistry} from './registry.js';

/** One Host-local preparation snapshot shared by instructions, context and
 * runtime output-schema assembly for both DSH and Codex. */
export function prepareTaskContext(input: QueryInput): PreparedTask {
  const task = (input.taskRegistry ?? defaultTaskRegistry).prepare(input);
  if (!input.selectChatMemory || task.responseMode !== 'answer') return task;
  const schema = task.outputSchema;
  return {...task, outputSchema: {...schema,
    properties: {...schema.properties as Record<string, unknown>, rememberCurrentMessage: {type: 'boolean'}},
    required: [...(Array.isArray(schema.required) ? schema.required : []), 'rememberCurrentMessage'],
  }};
}

export type {PreparedTask, TaskRegistry};
