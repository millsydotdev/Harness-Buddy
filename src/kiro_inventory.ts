import { ordinaryHarnessInventory, type OrdinaryInventoryLaunch } from './ordinary_native_inventory.js';

// Kiro CLI candidate paths: .kiro/skills, .agents/skills (3.7.1+ documented,
// installed version unobserved), and .kiro/settings/mcp.json in the selected
// global/project scope. Agent>project>global precedence, includeMcpJson,
// workflow opt-in and any live loading remain deliberately unobserved.
export function kiroInventory(home:string,project:string|null,launch?:OrdinaryInventoryLaunch){
  return ordinaryHarnessInventory('kiro',home,project,launch);
}
