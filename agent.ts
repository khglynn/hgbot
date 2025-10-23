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
});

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
  await agent.chat.sendMessages(chat.id, [message]);
  await app.client.assistant.threads.setStatus({
    channel_id: event.channel,
    status: "is typing...",
    thread_ts: event.thread_ts ?? event.ts,
  });
});

const agent = new blink.Agent();

agent.on("request", async (request) => {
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
        
        return `Successfully added content to the Notion page!`;
      },
    }),
    search_notion_databases: tool({
      description: "Search for Notion databases by title. Returns a list of databases the user can choose from to create new pages in.",
      inputSchema: z.object({
        query: z.string().describe("Search query to find relevant databases"),
      }),
      execute: async ({ query }) => {
        const response = await notion.search({
          query,
          page_size: 10,
        });
        // Filter for databases only
        const databases = response.results.filter((item: any) => item.object === "database");
        const results = databases.map((db: any) => ({
          id: db.id,
          title: db.title?.[0]?.plain_text || "Untitled Database",
          url: db.url,
        }));
        
        if (results.length === 0) {
          return "No databases found. Make sure your databases are shared with the Notion integration.";
        }
        
        return results;
      },
    }),
    get_database_properties: tool({
      description: "Get all properties and their types for a specific Notion database. This shows what fields can be set when creating a new page.",
      inputSchema: z.object({
        database_id: z.string().describe("The ID of the Notion database to get properties for"),
      }),
      execute: async ({ database_id }) => {
        try {
          // Remove hyphens if present (Notion API needs them removed)
          const cleanId = database_id.replace(/-/g, "");
          const database = await notion.databases.retrieve({ database_id: cleanId });
          const properties = (database as any).properties;
          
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
          // Remove hyphens if present (Notion API needs them removed)
          const cleanId = database_id.replace(/-/g, "");
          const database = await notion.databases.retrieve({ database_id: cleanId });
          const dbProperties = (database as any).properties;
        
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
              formattedProperties[propName] = {
                select: { name: String(propValue) },
              };
              break;
            case "multi_select":
              const values = Array.isArray(propValue) ? propValue : [propValue];
              formattedProperties[propName] = {
                multi_select: values.map((v) => ({ name: String(v) })),
              };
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
          }
        }
        
        // Create the page
        const page = await notion.pages.create({
          parent: { database_id: cleanId },
          properties: formattedProperties,
        });
        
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
    system: `You are a helpful Slack bot that helps users save content to Notion.

When a user sends text or an image, you have two options:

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