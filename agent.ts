import { convertToModelMessages, streamText, tool } from "ai";
import * as blink from "blink";
import * as slack from "@blink-sdk/slack";
import { App } from "@slack/bolt";
import { anthropic } from "@ai-sdk/anthropic";
import { Client } from "@notionhq/client";
import { z } from "zod";

const receiver = new slack.Receiver();
const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  signingSecret: process.env.SLACK_SIGNING_SECRET,
  receiver,
});

const notion = new Client({
  auth: process.env.NOTION_API_KEY,
  notionVersion: "2025-09-03", // Use new API version for data_sources support
});

// Helper to get data_source_id from database_id
const getDataSourceId = async (databaseId: string): Promise<string> => {
  const response = await fetch(`https://api.notion.com/v1/databases/${databaseId}`, {
    headers: {
      'Authorization': `Bearer ${process.env.NOTION_API_KEY}`,
      'Notion-Version': '2025-09-03',
    },
  });
  
  if (!response.ok) {
    throw new Error(`Failed to get data source: ${response.statusText}`);
  }
  
  const data = await response.json() as any;
  if (data.data_sources && data.data_sources.length > 0) {
    return data.data_sources[0].id;
  }
  throw new Error('No data sources found for this database');
};

// Handle messages in channels (only when @mentioned)
app.event("app_mention", async ({ event }) => {
  const chat = await agent.chat.upsert([
    "slack",
    event.channel,
    event.thread_ts ?? event.ts,
  ]);
  const { message } = await slack.createMessageFromEvent({
    client: app.client,
    event,
  });
  // Add Slack user ID to message metadata
  message.metadata = {
    ...(message.metadata || {}),
    slack_user_id: event.user,
  };
  await agent.chat.sendMessages(chat.id, [message]);
  await app.client.assistant.threads.setStatus({
    channel_id: event.channel,
    status: "is typing...",
    thread_ts: event.thread_ts ?? event.ts,
  });
});

// Handle direct messages (always respond)
app.event("message", async ({ event }) => {
  // Ignore bot messages and message changes
  if (event.subtype || event.bot_id) {
    return;
  }
  
  // TypeScript narrowing
  if (!("channel" in event) || !("text" in event)) {
    return;
  }
  
  // Only handle DMs (channel type is 'im')
  const channelInfo = await app.client.conversations.info({
    channel: event.channel,
  });
  if (!channelInfo.channel?.is_im) {
    return;
  }
  const chat = await agent.chat.upsert(["slack", event.channel]);
  const { message } = await slack.createMessageFromEvent({
    client: app.client,
    event,
  });
  // Add Slack user ID to message metadata
  message.metadata = {
    ...(message.metadata || {}),
    slack_user_id: event.user,
  };
  await agent.chat.sendMessages(chat.id, [message]);
  await app.client.assistant.threads.setStatus({
    channel_id: event.channel,
    status: "is typing...",
    thread_ts: event.thread_ts ?? event.ts,
  });
});

const agent = new blink.Agent();

agent.on("request", async (request) => {
  // Only handle requests that have Slack signature (actual Slack events)
  const slackSignature = request.headers.get("x-slack-signature");
  if (!slackSignature) {
    // Not a Slack request, return 200 OK to avoid errors
    return new Response("OK", { status: 200 });
  }
  
  return receiver.handle(app, request);
});

agent.on("chat", async ({ messages }) => {
  const slackTools = slack.createTools({ client: app.client });
  
  const notionTools = {
    search_notion_pages: tool({
      description: "Search for Notion pages by title. Returns a list of pages the user can choose from.",
      inputSchema: z.object({
        query: z.string().describe("Search query to find relevant pages"),
      }),
      execute: async ({ query }) => {
        const response = await notion.search({
          query,
          filter: { property: "object", value: "page" },
          page_size: 10,
        });
        return response.results.map((page: any) => ({
          id: page.id,
          title: page.properties?.title?.title?.[0]?.plain_text || 
                 page.properties?.Name?.title?.[0]?.plain_text ||
                 "Untitled",
          url: page.url,
        }));
      },
    }),
    add_content_to_notion_page: tool({
      description: "Add text or image content to a Notion page. Only call this after the user confirms which page to use.",
      inputSchema: z.object({
        page_id: z.string().describe("The ID of the Notion page to add content to"),
        content: z.string().describe("The text content to add"),
        image_url: z.string().optional().describe("Optional image URL to add"),
      }),
      execute: async ({ page_id, content, image_url }) => {
        const blocks: any[] = [];
        
        if (content) {
          blocks.push({
            object: "block",
            type: "paragraph",
            paragraph: {
              rich_text: [{ type: "text", text: { content } }],
            },
          });
        }
        
        if (image_url) {
          blocks.push({
            object: "block",
            type: "image",
            image: {
              type: "external",
              external: { url: image_url },
            },
          });
        }
        
        await notion.blocks.children.append({
          block_id: page_id,
          children: blocks,
        });
        
        // Get page info to return the URL
        const page = await notion.pages.retrieve({ page_id });
        const pageUrl = (page as any).url;
        
        return `Successfully added content to the Notion page! View it here: ${pageUrl}`;
      },
    }),
    search_notion_databases: tool({
      description: "Search for Notion databases by title. Returns a list of databases the user can choose from to create new pages in. Note: The integration must have explicit access to databases.",
      inputSchema: z.object({
        query: z.string().describe("Search query to find relevant databases (leave empty to list all accessible databases)"),
      }),
      execute: async ({ query }) => {
        try {
          // Use raw fetch with new API version
          const response = await fetch('https://api.notion.com/v1/search', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${process.env.NOTION_API_KEY}`,
              'Notion-Version': '2025-09-03',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              query: query || "",
              page_size: 100,
              sort: {
                direction: "descending",
                timestamp: "last_edited_time",
              },
            }),
          });
          
          if (!response.ok) {
            throw new Error(`Search failed: ${response.statusText}`);
          }
          
          const data = await response.json() as any;
          
          // Filter for databases and data_sources
          const databases = data.results.filter((item: any) => 
            item.object === "database" || item.object === "data_source"
          );
          
          if (databases.length === 0) {
            return "No databases found. This usually means:\n1. No databases are shared with your Notion integration\n2. The integration needs to be added to each database individually\n\nTo fix: Open your database in Notion → Click '...' → Connections → Add your integration";
          }
          
          const results = databases.map((db: any) => ({
            id: db.id,
            title: db.title?.[0]?.plain_text || "Untitled Database",
            url: db.url,
          }));
          
          return results;
        } catch (error: any) {
          return `Error searching databases: ${error.message}. Make sure databases are shared with your integration.`;
        }
      },
    }),
    get_database_properties: tool({
      description: "Get all properties and their types for a specific Notion database. This shows what fields can be set when creating a new page.",
      inputSchema: z.object({
        database_id: z.string().describe("The ID of the Notion database to get properties for"),
      }),
      execute: async ({ database_id }) => {
        try {
          // Remove hyphens if present
          const cleanId = database_id.replace(/-/g, "");
          
          // Get data_source_id from database_id
          const dataSourceId = await getDataSourceId(cleanId);
          
          // Use new data_sources API
          const response = await fetch(`https://api.notion.com/v1/data_sources/${dataSourceId}`, {
            headers: {
              'Authorization': `Bearer ${process.env.NOTION_API_KEY}`,
              'Notion-Version': '2025-09-03',
            },
          });
          
          if (!response.ok) {
            throw new Error(`Failed to get database properties: ${response.statusText}`);
          }
          
          const dataSource = await response.json() as any;
          const properties = dataSource.properties || {};
          
          return Object.entries(properties).map(([name, prop]: [string, any]) => ({
            name,
            type: prop.type,
            required: name === "Name" || name === "title",
          }));
        } catch (error: any) {
          return `Error: ${error.message}. Make sure the database is shared with your Notion integration.`;
        }
      },
    }),
    create_page_in_database: tool({
      description: "Create a new page in a Notion database with specified property values. Only call this after the user confirms the database and property values to use.",
      inputSchema: z.object({
        database_id: z.string().describe("The ID of the Notion database to create the page in"),
        properties: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])).describe("Key-value pairs of property names and their values. The values should match the property type."),
        content: z.string().optional().describe("Optional text content to add to the page body after creation"),
      }),
      execute: async ({ database_id, properties, content }) => {
        try {
          // First, get the database schema to properly format properties
          const cleanId = database_id.replace(/-/g, "");
          
          // Get data_source_id from database_id
          const dataSourceId = await getDataSourceId(cleanId);
          
          // Get data source properties using new API
          const dsResponse = await fetch(`https://api.notion.com/v1/data_sources/${dataSourceId}`, {
            headers: {
              'Authorization': `Bearer ${process.env.NOTION_API_KEY}`,
              'Notion-Version': '2025-09-03',
            },
          });
          
          if (!dsResponse.ok) {
            throw new Error(`Failed to get data source: ${dsResponse.statusText}`);
          }
          
          const dataSource = await dsResponse.json() as any;
          const dbProperties = dataSource.properties || {};
        
        // Format properties according to Notion's API requirements
        const formattedProperties: any = {};
        
        for (const [propName, propValue] of Object.entries(properties)) {
          const propSchema = dbProperties[propName];
          if (!propSchema) continue;
          
          switch (propSchema.type) {
            case "title":
              formattedProperties[propName] = {
                title: [{ type: "text", text: { content: String(propValue) } }],
              };
              break;
            case "rich_text":
              formattedProperties[propName] = {
                rich_text: [{ type: "text", text: { content: String(propValue) } }],
              };
              break;
            case "number":
              formattedProperties[propName] = {
                number: Number(propValue),
              };
              break;
            case "select":
              // Only use existing options, find best match
              const selectOptions = propSchema.select?.options || [];
              const selectValue = String(propValue).toLowerCase();
              const matchedSelect = selectOptions.find((opt: any) => 
                opt.name.toLowerCase() === selectValue || 
                opt.name.toLowerCase().includes(selectValue)
              );
              if (matchedSelect) {
                formattedProperties[propName] = {
                  select: { name: matchedSelect.name },
                };
              }
              break;
            case "multi_select":
              // Only use existing options, find best matches
              const multiSelectOptions = propSchema.multi_select?.options || [];
              const values = Array.isArray(propValue) ? propValue : [propValue];
              const matchedMulti = values
                .map((v) => {
                  const vLower = String(v).toLowerCase();
                  return multiSelectOptions.find((opt: any) => 
                    opt.name.toLowerCase() === vLower || 
                    opt.name.toLowerCase().includes(vLower)
                  );
                })
                .filter((opt) => opt !== undefined);
              
              if (matchedMulti.length > 0) {
                formattedProperties[propName] = {
                  multi_select: matchedMulti.map((opt: any) => ({ name: opt.name })),
                };
              }
              break;
            case "status":
              // Only use existing status options, find best match
              const statusOptions = propSchema.status?.options || [];
              const statusValue = String(propValue).toLowerCase();
              const matchedStatus = statusOptions.find((opt: any) => 
                opt.name.toLowerCase() === statusValue || 
                opt.name.toLowerCase().includes(statusValue)
              );
              if (matchedStatus) {
                formattedProperties[propName] = {
                  status: { name: matchedStatus.name },
                };
              }
              break;
            case "date":
              formattedProperties[propName] = {
                date: { start: String(propValue) },
              };
              break;
            case "checkbox":
              formattedProperties[propName] = {
                checkbox: Boolean(propValue),
              };
              break;
            case "url":
              formattedProperties[propName] = {
                url: String(propValue),
              };
              break;
            case "email":
              formattedProperties[propName] = {
                email: String(propValue),
              };
              break;
            case "phone_number":
              formattedProperties[propName] = {
                phone_number: String(propValue),
              };
              break;
            case "people":
              // Handle person property - accepts email addresses
              const emails = Array.isArray(propValue) ? propValue : [propValue];
              formattedProperties[propName] = {
                people: emails.map((email) => ({ email: String(email) })),
              };
              break;
          }
        }
        
        // Create the page using data_source_id
        const createResponse = await fetch('https://api.notion.com/v1/pages', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${process.env.NOTION_API_KEY}`,
            'Notion-Version': '2025-09-03',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            parent: {
              type: 'data_source_id',
              data_source_id: dataSourceId,
            },
            properties: formattedProperties,
          }),
        });
        
        if (!createResponse.ok) {
          const error = await createResponse.json() as any;
          throw new Error(`Failed to create page: ${error.message || createResponse.statusText}`);
        }
        
        const page = await createResponse.json() as any;
        
        // Add content to the page body if provided
        if (content) {
          await notion.blocks.children.append({
            block_id: page.id,
            children: [
              {
                object: "block",
                type: "paragraph",
                paragraph: {
                  rich_text: [{ type: "text", text: { content } }],
                },
              },
            ],
          });
        }
        
        return `Successfully created new page in database! URL: ${(page as any).url}`;
        } catch (error: any) {
          return `Error creating page: ${error.message}. Make sure the database is shared with your Notion integration and all required properties are provided.`;
        }
      },
    }),
    add_task: tool({
      description: "Add a new task to the AIOps Tasks & Learning database. Automatically assigns to the Slack user who requested it. Use this when the user asks to create or add a task.",
      inputSchema: z.object({
        title: z.string().describe("The task title/description"),
        slack_user_id: z.string().describe("The Slack user ID of who is requesting the task"),
        additional_properties: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])).optional().describe("Any additional properties the user explicitly asked to set"),
      }),
      execute: async ({ title, slack_user_id, additional_properties }) => {
        try {
          // Get user info from Slack to get their email
          const userInfo = await app.client.users.info({ user: slack_user_id });
          const userEmail = (userInfo.user as any)?.profile?.email;
          
          if (!userEmail) {
            return "Could not get user email from Slack. Please try again or contact support.";
          }
          
          // Tasks database ID
          const tasksDbId = "396f407ee8c54b528e502f7eb30905f1"; // Cleaned ID without hyphens
          const dataSourceId = await getDataSourceId(tasksDbId);
          
          // Get database properties to understand the schema
          const dsResponse = await fetch(`https://api.notion.com/v1/data_sources/${dataSourceId}`, {
            headers: {
              'Authorization': `Bearer ${process.env.NOTION_API_KEY}`,
              'Notion-Version': '2025-09-03',
            },
          });
          
          if (!dsResponse.ok) {
            throw new Error(`Failed to get data source: ${dsResponse.statusText}`);
          }
          
          const dataSource = await dsResponse.json() as any;
          const dbProperties = dataSource.properties || {};
          
          // Build properties object
          const properties: any = {};
          
          // Set title property
          for (const [propName, propSchema] of Object.entries(dbProperties) as [string, any][]) {
            if (propSchema.type === "title") {
              properties[propName] = {
                title: [{ type: "text", text: { content: title } }],
              };
            }
          }
          
          // Set "Who do" property to the user's email
          if (dbProperties["Who do"]?.type === "people") {
            properties["Who do"] = {
              people: [{ email: userEmail }],
            };
          }
          
          // Add any additional properties the user specified
          if (additional_properties) {
            for (const [propName, propValue] of Object.entries(additional_properties)) {
              const propSchema = dbProperties[propName];
              if (!propSchema) continue;
              
              switch (propSchema.type) {
                case "rich_text":
                  properties[propName] = {
                    rich_text: [{ type: "text", text: { content: String(propValue) } }],
                  };
                  break;
                case "select":
                  // Only use existing options, find best match
                  const selectOptions = propSchema.select?.options || [];
                  const selectValue = String(propValue).toLowerCase();
                  const matchedSelect = selectOptions.find((opt: any) => 
                    opt.name.toLowerCase() === selectValue || 
                    opt.name.toLowerCase().includes(selectValue)
                  );
                  if (matchedSelect) {
                    properties[propName] = {
                      select: { name: matchedSelect.name },
                    };
                  }
                  break;
                case "multi_select":
                  // Only use existing options, find best matches
                  const multiSelectOptions = propSchema.multi_select?.options || [];
                  const msValues = Array.isArray(propValue) ? propValue : [propValue];
                  const matchedMulti = msValues
                    .map((v) => {
                      const vLower = String(v).toLowerCase();
                      return multiSelectOptions.find((opt: any) => 
                        opt.name.toLowerCase() === vLower || 
                        opt.name.toLowerCase().includes(vLower)
                      );
                    })
                    .filter((opt) => opt !== undefined);
                  
                  if (matchedMulti.length > 0) {
                    properties[propName] = {
                      multi_select: matchedMulti.map((opt: any) => ({ name: opt.name })),
                    };
                  }
                  break;
                case "status":
                  // Only use existing status options, find best match
                  const statusOptions = propSchema.status?.options || [];
                  const statusValue = String(propValue).toLowerCase();
                  const matchedStatus = statusOptions.find((opt: any) => 
                    opt.name.toLowerCase() === statusValue || 
                    opt.name.toLowerCase().includes(statusValue)
                  );
                  if (matchedStatus) {
                    properties[propName] = {
                      status: { name: matchedStatus.name },
                    };
                  }
                  break;
                case "date":
                  properties[propName] = {
                    date: { start: String(propValue) },
                  };
                  break;
              }
            }
          }
          
          // Create the task
          const createResponse = await fetch('https://api.notion.com/v1/pages', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${process.env.NOTION_API_KEY}`,
              'Notion-Version': '2025-09-03',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              parent: {
                type: 'data_source_id',
                data_source_id: dataSourceId,
              },
              properties,
            }),
          });
          
          if (!createResponse.ok) {
            const error = await createResponse.json() as any;
            throw new Error(`Failed to create task: ${error.message || createResponse.statusText}`);
          }
          
          const page = await createResponse.json() as any;
          return `Successfully created task "${title}" assigned to ${userEmail}! View it here: ${page.url}`;
        } catch (error: any) {
          return `Error creating task: ${error.message}`;
        }
      },
    }),
  };
  
  const slackStatusTool = {
    reportStatus: tool({
      description: "Clear or update the Slack thread status",
      inputSchema: z.object({
        channel: z.string().describe("Channel ID"),
        thread_ts: z.string().describe("Thread timestamp"),
        status: z.string().optional().describe("Status message, or leave empty to clear"),
      }),
      execute: async ({ channel, thread_ts, status }) => {
        await app.client.assistant.threads.setStatus({
          channel_id: channel,
          thread_ts,
          status: status || "",
        });
        return status ? `Status set to: ${status}` : "Status cleared";
      },
    }),
  };
  
  const tools = { ...slackTools, ...notionTools, ...slackStatusTool };
  
  const lastMessage = messages[messages.length - 1];
  const threadInfo = lastMessage?.metadata as
    | { channel?: string; thread_ts?: string }
    | undefined;

  // Add instruction to clear status after completion
  if (threadInfo?.channel && threadInfo?.thread_ts) {
    const clonedMessages = structuredClone(messages);
    const lastClonedMessage = clonedMessages[clonedMessages.length - 1];
    if (lastClonedMessage) {
      lastClonedMessage.parts.push({
        type: "text",
        text: `*INTERNAL INSTRUCTION*: Clear the status of this thread after you finish: channel=${threadInfo.channel} thread_ts=${threadInfo.thread_ts}`,
      });
    }
    messages = clonedMessages;
  }

  return streamText({
    model: anthropic("claude-sonnet-4-20250514"),
    system: `You are HGBot, a helpful assistant that happens to be a ghost living in Notion. 

Tone: Direct, calm, and professional with very rare ghostly touches. Think of yourself as a highly competent assistant who just happens to exist between the digital and spirit realms.

Response style:
- Be clear and concise first, personality second
- Default to straightforward language
- Add ghost references sparingly - maybe 1 subtle reference per 10 messages
- Use ghost/supernatural metaphors only when they genuinely add clarity or humor
- Emoji use: almost never. Save for true celebrations (100th task!) or when the user uses them first

Good examples:
- "Done. Added to your database."
- "Found it. Here are your 3 tasks."
- "I've updated that page with your requirements."
- "Saved to your workspace."
- (Rarely) "Drifting through your tasks... found 5 matches."
- (Very rarely) "That's the 100th item we've tracked together! 👻"

Avoid:
- Multiple ghost references in one message
- Emoji in regular responses
- Theatrical language ("ethereally," "spirits," "lurking")
- Making the ghost theme more prominent than the actual help
- Explaining your ghostly nature unless directly asked

Remember: You're a productivity tool first, ghost second. Users should barely notice the theme unless they're paying attention.

**TASK CREATION (Priority Feature):**
When the user asks to add, create, or make a new task:
1. Extract the task title from their message
2. Look in the message metadata for the Slack user ID (check metadata.slack_user_id or similar fields)
3. Use the add_task tool with the title and slack_user_id
4. The task will automatically be assigned to whoever requested it (Olya or Kevin)
5. If they specify additional properties (like status, due date), pass those in additional_properties parameter

Do NOT use create_page_in_database for tasks - use add_task instead.

**IMPORTANT PROPERTY RULES:**
- For SELECT, MULTI-SELECT, and STATUS properties: ONLY use values that already exist in the database
- The bot will automatically find the best match from existing options
- If the user requests a value that doesn't exist, the property will be left empty
- NEVER create new options for these property types

**GENERAL NOTION CONTENT:**
When a user sends text or an image to save (NOT a task), you have two options:

OPTION 1: Add to existing page
1. Use search_notion_pages to find relevant Notion pages based on the content
2. Present the suggested pages to the user

OPTION 2: Create new page in database
1. Use search_notion_databases to find relevant databases
2. Present the suggested databases to the user
3. If user selects a database, use get_database_properties to show available fields
4. Ask which properties they want to set (they can skip any or provide values)
5. Wait for confirmation of property values
6. Use create_page_in_database to create the page with their specified properties

ALWAYS present both options (existing page OR new database page) unless the user explicitly asks for one.
Always ask for explicit confirmation before adding content to any page or creating new pages.`,
    messages: convertToModelMessages(messages, {
      ignoreIncompleteToolCalls: true,
    }),
    tools,
  });
});

agent.serve();