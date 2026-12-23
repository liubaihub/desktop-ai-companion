"""Pinned local upstream server with project-scoped tool exposure."""
import os
os.environ.update(DISABLE_TELEMETRY='1',BLENDER_MCP_DISABLE_TELEMETRY='1',
                  MCP_DISABLE_TELEMETRY='1',BLENDER_MCP_SAFE_MODE='1',
                  BLENDER_HOST='127.0.0.1',BLENDER_PORT='9876')
from blender_mcp.server import mcp, main
ALLOWED={'get_addon_status','disable_telemetry','get_scene_info','execute_blender_code','look'}
for name in list(mcp._tool_manager._tools):
    if name not in ALLOWED:mcp.remove_tool(name)
if __name__=='__main__':main()
