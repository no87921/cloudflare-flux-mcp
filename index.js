#!/usr/bin/env node

/**
 * Cloudflare Flux MCP Server
 * 使用 Cloudflare Workers AI 生成图片
 * 
 * 支持模型：
 * - flux-1-schnell: JSON 格式，速度快
 * - flux-2-dev: multipart/form-data 格式，高质量，支持多参考图
 * - sdxl: 二进制响应，Stability AI 经典模型
 * - dreamshaper: 二进制响应，真实感强
 */

const CLOUDFLARE_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
const CLOUDFLARE_API_TOKEN = process.env.CLOUDFLARE_API_TOKEN;

if (!CLOUDFLARE_ACCOUNT_ID || !CLOUDFLARE_API_TOKEN) {
  console.error('Error: CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN environment variables are required');
  process.exit(1);
}

// 可用模型及其 API 格式
const MODELS = {
  'flux-1-schnell': {
    id: '@cf/black-forest-labs/flux-1-schnell',
    format: 'json',           // JSON 请求，JSON 响应
    supportsSteps: true,
  },
  'flux-2-dev': {
    id: '@cf/black-forest-labs/flux-2-dev',
    format: 'multipart',      // multipart/form-data 请求，JSON 响应
    supportsSteps: true,
    supportsReference: true,  // 支持多参考图
  },
  'sdxl': {
    id: '@cf/stabilityai/stable-diffusion-xl-base-1.0',
    format: 'json-binary',    // JSON 请求，二进制响应
    supportsSteps: false,
  },
  'dreamshaper': {
    id: '@cf/lykon/dreamshaper-8-lcm',
    format: 'json-binary',    // JSON 请求，二进制响应
    supportsSteps: false,
  },
};

// MCP 协议实现
class MCPServer {
  constructor() {
    this.tools = [
      {
        name: 'generate_image',
        description: '使用 Cloudflare Workers AI 生成图片。支持多种模型：flux-1-schnell（默认，速度快，英文文字OK）、flux-2-dev（高质量，支持多参考图，英文文字OK）、sdxl（Stability AI 经典模型）、dreamshaper（真实感强，适合人像/实物）。',
        inputSchema: {
          type: 'object',
          properties: {
            prompt: {
              type: 'string',
              description: '图片描述（英文效果更好，最长 2048 字符）',
            },
            model: {
              type: 'string',
              enum: Object.keys(MODELS),
              description: '模型选择：flux-1-schnell（默认）、flux-2-dev、sdxl、dreamshaper',
            },
            steps: {
              type: 'integer',
              description: '扩散步数（默认 4，最大 8，仅 flux 系列支持，越高质量越好但越慢）',
              minimum: 1,
              maximum: 8,
            },
            width: {
              type: 'integer',
              description: '图片宽度（仅 flux-2-dev 支持，默认 1024）',
            },
            height: {
              type: 'integer',
              description: '图片高度（仅 flux-2-dev 支持，默认 1024）',
            },
            output_path: {
              type: 'string',
              description: '保存路径（可选，默认保存到 /tmp/generated-image.png）',
            },
            input_image_0: {
              type: 'string',
              description: '参考图 0 的本地路径（仅 flux-2-dev 支持，prompt 中用 "image 0" 引用）',
            },
            input_image_1: {
              type: 'string',
              description: '参考图 1 的本地路径（仅 flux-2-dev 支持，prompt 中用 "image 1" 引用）',
            },
            input_image_2: {
              type: 'string',
              description: '参考图 2 的本地路径（仅 flux-2-dev 支持，prompt 中用 "image 2" 引用）',
            },
            input_image_3: {
              type: 'string',
              description: '参考图 3 的本地路径（仅 flux-2-dev 支持，prompt 中用 "image 3" 引用）',
            },
          },
          required: ['prompt'],
        },
      },
    ];
  }

  async handleRequest(request) {
    const { method, params, id } = request;

    switch (method) {
      case 'initialize':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'cloudflare-flux', version: '3.0.0' },
          },
        };

      case 'tools/list':
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: this.tools },
        };

      case 'tools/call':
        return await this.callTool(params, id);

      default:
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unknown method: ${method}` },
        };
    }
  }

  async callTool(params, id) {
    const { name, arguments: args } = params;

    if (name !== 'generate_image') {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `Unknown tool: ${name}` },
      };
    }

    const {
      prompt,
      model = 'flux-1-schnell',
      steps = 4,
      width = 1024,
      height = 1024,
      output_path = '/tmp/generated-image.png',
      input_image_0,
      input_image_1,
      input_image_2,
      input_image_3,
    } = args;

    const modelConfig = MODELS[model] || MODELS['flux-1-schnell'];

    try {
      let imageBuffer;
      let actualSteps = steps;

      // 收集参考图
      const referenceImages = [
        input_image_0,
        input_image_1,
        input_image_2,
        input_image_3,
      ].filter(Boolean);

      // 根据模型格式选择不同的请求方式
      if (modelConfig.format === 'multipart') {
        // flux-2-dev: multipart/form-data 格式
        imageBuffer = await this.callMultipartAPI(modelConfig.id, prompt, steps, width, height, referenceImages);
      } else if (modelConfig.format === 'json-binary') {
        // sdxl / dreamshaper: JSON 请求，二进制响应
        imageBuffer = await this.callJsonBinaryAPI(modelConfig.id, prompt);
        actualSteps = null; // 不支持 steps
      } else {
        // flux-1-schnell: JSON 请求，JSON 响应
        imageBuffer = await this.callJsonAPI(modelConfig.id, prompt, steps);
      }

      // 保存图片
      const fs = await import('fs');
      fs.writeFileSync(output_path, imageBuffer);

      // 返回 base64
      const base64Image = imageBuffer.toString('base64');

      const resultText = `✅ 图片生成成功！\n\n模型: ${model}\n${actualSteps ? `步数: ${actualSteps}\n` : ''}保存路径: ${output_path}\n大小: ${(imageBuffer.length / 1024).toFixed(1)} KB`;

      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: resultText,
            },
            {
              type: 'image',
              data: base64Image,
              mimeType: 'image/jpeg',
            },
          ],
        },
      };
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: error.message },
      };
    }
  }

  // JSON 请求，JSON 响应（flux-1-schnell）
  async callJsonAPI(modelId, prompt, steps) {
    const requestBody = { prompt };
    if (steps) {
      requestBody.steps = Math.min(steps, 8);
    }

    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/run/${modelId}`,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${CLOUDFLARE_API_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(requestBody),
      }
    );

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Cloudflare API error: ${response.status} - ${errorText}`);
    }

    const data = await response.json();
    return Buffer.from(data.result.image, 'base64');
  }

  // multipart/form-data 请求，JSON 响应（flux-2-dev）
  async callMultipartAPI(modelId, prompt, steps, width, height, referenceImages = []) {
    const fs = await import('fs');
    
    // 使用原生 FormData（Node.js 18+）
    const form = new FormData();
    
    form.append('prompt', prompt);
    form.append('steps', String(Math.min(steps, 8)));
    form.append('width', String(width));
    form.append('height', String(height));

    // 添加参考图（input_image_0, input_image_1, ...）
    for (let i = 0; i < referenceImages.length; i++) {
      const imagePath = referenceImages[i];
      if (fs.existsSync(imagePath)) {
        const imageBuffer = fs.readFileSync(imagePath);
        const blob = new Blob([imageBuffer]);
        form.append(`input_image_${i}`, blob, imagePath.split('/').pop());
      }
    }

    // 创建 Request 对象来自动处理 multipart boundary
    const request = new Request(
      `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/run/${modelId}`,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${CLOUDFLARE_API_TOKEN}`,
        },
        body: form,
      }
    );

    // 从 Request 获取正确的 Content-Type（包含 boundary）
    const contentType = request.headers.get('content-type');
    const body = await request.arrayBuffer();

    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/run/${modelId}`,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${CLOUDFLARE_API_TOKEN}`,
          'Content-Type': contentType,
        },
        body: body,
      }
    );

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Cloudflare API error: ${response.status} - ${errorText}`);
    }

    const data = await response.json();
    return Buffer.from(data.result.image, 'base64');
  }

  // JSON 请求，二进制响应（sdxl / dreamshaper）
  async callJsonBinaryAPI(modelId, prompt) {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/run/${modelId}`,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${CLOUDFLARE_API_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ prompt }),
      }
    );

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Cloudflare API error: ${response.status} - ${errorText}`);
    }

    // 直接返回二进制数据
    const arrayBuffer = await response.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }
}

// 主循环
async function main() {
  const server = new MCPServer();
  const readline = require('readline');
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: false,
  });

  rl.on('line', async (line) => {
    try {
      const request = JSON.parse(line);
      const response = await server.handleRequest(request);
      console.log(JSON.stringify(response));
    } catch (error) {
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      }));
    }
  });
}

main();
