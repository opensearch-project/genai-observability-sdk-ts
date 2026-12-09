// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Example 09: Multi-agent travel planner (simulated)
 *
 * An orchestrator agent that calls two sub-agents, each with a model step and a tool, with
 * no model or framework: the spans come from withObserve() / observe() and enrich(). It is
 * the observability stack's multi-agent planner, instrumented with this SDK instead of
 * hand-written OpenTelemetry setup and span.setAttribute() calls.
 *
 *   invoke_agent travel-planner
 *   ├── chat planning
 *   ├── invoke_agent weather-agent
 *   │   ├── chat weather-reasoning
 *   │   └── execute_tool fetch_weather_api
 *   ├── invoke_agent events-agent
 *   │   ├── chat events-reasoning
 *   │   └── execute_tool fetch_events_api
 *   └── chat summarize
 *
 * Run: npx tsx examples/basics/09_multi_agent_planner.ts
 */

import { Op, enrich, observe, register, withObserve } from '../../src/index.js';

// OTLP endpoint: OTEL_EXPORTER_OTLP_ENDPOINT, else http://localhost:4318.
const provider = await register({ serviceName: 'travel-planner', autoInstrument: false });

const MODELS: Array<[string, string]> = [
  ['claude-sonnet-4.5', 'anthropic'],
  ['gpt-4.1', 'openai'],
  ['nova-pro', 'amazon'],
];
const WEATHER: Record<string, { temperature: string; condition: string }> = {
  paris: { temperature: '14C', condition: 'rainy' },
  tokyo: { temperature: '22C', condition: 'sunny' },
};
const EVENTS: Record<string, string[]> = {
  paris: ['Louvre Late Night', 'Seine River Cruise'],
  tokyo: ['Shibuya Night Walk', 'Tsukiji Outer Market'],
};

// Simulated model calls, tokens and latency (Math.random: not security relevant).
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const between = (min: number, max: number) => min + Math.floor(Math.random() * (max - min));
const pickModel = () => MODELS[between(0, MODELS.length)];

/** A simulated model step: one `chat <name>` span with model, tokens and finish reason. */
const modelStep = (name: string, [model, provider]: [string, string], finishReason: string) =>
  withObserve(name, { op: Op.CHAT }, async () => {
    enrich({ model, provider, inputTokens: between(100, 800), outputTokens: between(50, 200), finishReason });
    await sleep(between(10, 40));
  });

// Tools (leaf spans)
const fetchWeather = observe({ name: 'fetch_weather_api', op: Op.EXECUTE_TOOL }, async (city: string) => {
  await sleep(between(10, 40));
  return { city, ...(WEATHER[city.toLowerCase()] ?? { temperature: '20C', condition: 'sunny' }) };
});
const fetchEvents = observe({ name: 'fetch_events_api', op: Op.EXECUTE_TOOL }, async (city: string) => {
  await sleep(between(10, 40));
  return EVENTS[city.toLowerCase()] ?? [`${city} Walking Tour`];
});

// Sub-agents: a model step that picks the tool, then the tool
const weatherAgent = (city: string) =>
  withObserve('weather-agent', { op: Op.INVOKE_AGENT }, async () => {
    const model = pickModel();
    enrich({ model: model[0], provider: model[1], agentId: 'weather-agent-001' });
    await modelStep('weather-reasoning', model, 'tool_calls');
    const w = await fetchWeather(city);
    return `The weather in ${city} is ${w.condition} at ${w.temperature}.`;
  });
const eventsAgent = (city: string) =>
  withObserve('events-agent', { op: Op.INVOKE_AGENT }, async () => {
    const model = pickModel();
    enrich({ model: model[0], provider: model[1], agentId: 'events-agent-001' });
    await modelStep('events-reasoning', model, 'tool_calls');
    return fetchEvents(city);
  });

// The orchestrator: plan, fan out to the sub-agents, summarize
const planTrip = (city: string) =>
  withObserve('travel-planner', { op: Op.INVOKE_AGENT }, async () => {
    const model = pickModel();
    enrich({
      model: model[0],
      provider: model[1],
      agentId: 'travel-planner-001',
      inputMessages: [{ role: 'user', parts: [{ type: 'text', content: `Plan a trip to ${city}` }] }],
    });
    await modelStep('planning', model, 'tool_calls');
    const weather = await weatherAgent(city);
    const events = await eventsAgent(city);
    await modelStep('summarize', model, 'stop');
    const plan = `${city} looks wonderful. ${weather} Check out ${events.slice(0, 2).join(', ')}.`;
    enrich({ outputMessages: [{ role: 'assistant', parts: [{ type: 'text', content: plan }] }] });
    return plan;
  });

for (const city of ['Paris', 'Tokyo']) console.log(`${city}: ${await planTrip(city)}`);

// Send the spans before the process exits.
await provider.shutdown();
