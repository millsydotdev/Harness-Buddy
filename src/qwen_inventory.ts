import { ordinaryHarnessInventory, type OrdinaryInventoryLaunch } from './ordinary_native_inventory.js';

// Qwen Code fc17f9f0 docs/features/{skills,mcp}.md and
// docs/configuration/settings.md: selected user/project candidates only.
// System settings, .mcp.json, precedence, trust and version remain unresolved.
export function qwenInventory(home:string,project:string|null,launch?:OrdinaryInventoryLaunch){
  return ordinaryHarnessInventory('qwen',home,project,launch);
}
