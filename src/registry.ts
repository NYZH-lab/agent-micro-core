import { DockedAgent } from "./dock.js";
import { AgentCard } from "./schema.js";

/**
 * Lightweight, declarative registry of docked agents.
 * Powers auto-delegation, A2A agent-card discovery, and future MCP relay servers
 * without fragile network port scanning.
 */
export class AgentRegistry {
  private readonly agents = new Map<string, DockedAgent>();

  register(agent: DockedAgent): this {
    this.agents.set(agent.def.id, agent);
    return this;
  }

  registerAll(agents: DockedAgent[]): this {
    for (const agent of agents) {
      this.register(agent);
    }
    return this;
  }

  unregister(agentId: string): boolean {
    return this.agents.delete(agentId);
  }

  get(agentId: string): DockedAgent | undefined {
    return this.agents.get(agentId);
  }

  require(agentId: string): DockedAgent {
    const agent = this.agents.get(agentId);
    if (!agent) {
      throw new Error(`Agent "${agentId}" is not registered in AgentRegistry`);
    }
    return agent;
  }

  has(agentId: string): boolean {
    return this.agents.has(agentId);
  }

  list(): DockedAgent[] {
    return Array.from(this.agents.values());
  }

  listCards(): AgentCard[] {
    return this.list().map((a) => a.getCard());
  }

  search(query: string): AgentCard[] {
    const needle = query.trim().toLowerCase();
    if (!needle) return this.listCards();
    return this.listCards().filter((card) => {
      const haystack = [
        card.id,
        card.name,
        card.description,
        ...card.tags,
        ...card.skills.map((s) => `${s.name} ${s.description}`),
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(needle);
    });
  }
}
