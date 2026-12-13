// Pub/Sub emulator REST client and the run-long subscriber (contract §3.2): each manifest topic is created when absent,
// one fresh subscription per topic (kit-<run id>-<n>) is pulled for the rest of the run.
import { request } from "./http.mjs";
import { sleep } from "./util.mjs";

export class PubSubEmulator {
  constructor(host, project) {
    this.base = `http://${host}/v1/projects/${encodeURIComponent(project)}`;
    this.project = project;
  }

  async ensureTopic(topic) {
    const r = await request(`${this.base}/topics/${encodeURIComponent(topic)}`, { method: "PUT", headers: { "content-type": "application/json" }, body: "{}" });
    if (r.status === 200 || r.status === 409) return;
    throw new Error(`emulator: create topic ${topic} ${r.status === 0 ? `no response (${r.error})` : `answered ${r.status}`}`);
  }

  async createSubscription(name, topic) {
    const r = await request(`${this.base}/subscriptions/${encodeURIComponent(name)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ topic: `projects/${this.project}/topics/${topic}`, ackDeadlineSeconds: 60 }),
    });
    if (r.status !== 200) throw new Error(`emulator: create subscription for ${topic} ${r.status === 0 ? `no response (${r.error})` : `answered ${r.status}`}`);
  }

  async deleteSubscription(name) {
    await request(`${this.base}/subscriptions/${encodeURIComponent(name)}`, { method: "DELETE" });
  }

  /** One pull (returnImmediately); returns receivedMessages ([] on any failure). */
  async pull(name, maxMessages = 100) {
    const r = await request(`${this.base}/subscriptions/${encodeURIComponent(name)}:pull`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ maxMessages, returnImmediately: true }),
    });
    if (r.status !== 200 || !r.json) return [];
    return Array.isArray(r.json.receivedMessages) ? r.json.receivedMessages : [];
  }

  async acknowledge(name, ackIds) {
    if (!ackIds.length) return;
    await request(`${this.base}/subscriptions/${encodeURIComponent(name)}:acknowledge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ackIds }),
    });
  }
}

/** Decodes one received message: { topic, envelope (object|null), parseError, attributes }. */
export function decodeMessage(topic, received) {
  const msg = received?.message ?? {};
  let envelope = null;
  let parseError = null;
  try {
    const text = Buffer.from(String(msg.data ?? ""), "base64").toString("utf8");
    envelope = JSON.parse(text);
  } catch {
    parseError = "message data is not base64 JSON";
  }
  return { topic, envelope, parseError, attributes: msg.attributes ?? {}, messageId: msg.messageId };
}

export class Subscriber {
  constructor(emulator, runId) {
    this.emulator = emulator;
    this.runId = runId;
    this.subs = []; // {name, topic}
    this.messages = [];
    this.running = false;
    this.loop = null;
  }

  async subscribe(topics) {
    let n = 0;
    for (const topic of topics) {
      n += 1;
      await this.emulator.ensureTopic(topic);
      const name = `kit-${this.runId}-${n}`;
      await this.emulator.createSubscription(name, topic);
      this.subs.push({ name, topic });
    }
  }

  async pullOnce() {
    let got = 0;
    for (const s of this.subs) {
      const received = await this.emulator.pull(s.name);
      for (const r of received) this.messages.push(decodeMessage(s.topic, r));
      got += received.length;
      await this.emulator.acknowledge(s.name, received.map((r) => r.ackId).filter(Boolean));
    }
    return got;
  }

  start() {
    this.running = true;
    this.loop = (async () => {
      while (this.running) {
        await this.pullOnce().catch(() => {});
        await sleep(250);
      }
    })();
  }

  /** Pulls until a pull returns nothing (bounded). */
  async drain() {
    for (let i = 0; i < 20; i += 1) if ((await this.pullOnce().catch(() => 0)) === 0) break;
  }

  async stop() {
    this.running = false;
    await this.loop?.catch(() => {});
    for (const s of this.subs) await this.emulator.deleteSubscription(s.name).catch(() => {});
  }
}
