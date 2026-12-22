/** Where agents reach the factory over the Model Context Protocol. */
export const mcpAddress = () => `${window.location.origin}/mcp`;
/** What an MCP client's settings file takes. */
export const clientConfig = (url: string, token: string) =>
  JSON.stringify(
    {
      mcpServers: {
        "lictory-shift": { type: "http", url, headers: { Authorization: `Bearer ${token}` } },
      },
    },
    null,
    2,
  );
