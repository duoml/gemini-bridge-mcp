import { GoogleGenAI } from "@google/genai";

export interface ApiFallbackRequest {
  apiKey: string;
  model: string;
  prompt: string;
  bundleText?: string;
}

export async function runApiFallback(req: ApiFallbackRequest): Promise<string> {
  const ai = new GoogleGenAI({ apiKey: req.apiKey });
  const contents = req.bundleText
    ? `${req.prompt}\n\n---\n\n以下是附带的本地上下文内容：\n\n${req.bundleText}`
    : req.prompt;

  const resp = await ai.models.generateContent({
    model: req.model,
    contents,
  });
  return resp.text ?? "";
}
