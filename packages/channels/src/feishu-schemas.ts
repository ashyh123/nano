import { z } from "zod";

export const FeishuTokenResponseSchema = z.object({
  code: z.number(),
  msg: z.string().optional(),
  tenant_access_token: z.string().min(1).optional(),
  expire: z.number().positive().optional(),
});

export const FeishuApiResponseSchema = z.object({
  code: z.number(),
  msg: z.string().optional(),
  data: z
    .object({
      message_id: z.string().optional(),
    })
    .optional(),
});

export const FeishuImageUploadResponseSchema = z.object({
  code: z.number(),
  msg: z.string().optional(),
  data: z
    .object({
      image_key: z.string().min(1).optional(),
    })
    .optional(),
});

export const FeishuTextContentSchema = z.object({
  text: z.string(),
});

export const FeishuParentMessageResponseSchema = z.object({
  code: z.number().optional(),
  data: z
    .object({
      items: z
        .array(
          z.object({
            message_id: z.string().optional(),
            msg_type: z.string().optional(),
            message_type: z.string().optional(),
            body: z
              .object({
                content: z.string().optional(),
              })
              .optional(),
          }),
        )
        .optional(),
    })
    .optional(),
});

const FeishuMergeForwardItemSchema = z.object({
  message_id: z.string().optional(),
  upper_message_id: z.string().optional(),
  msg_type: z.string().optional(),
  message_type: z.string().optional(),
  create_time: z.union([z.string(), z.number()]).nullish(),
  sender: z
    .object({
      id: z.string().optional(),
      id_type: z.string().optional(),
      sender_type: z.string().optional(),
      name: z.string().optional(),
    })
    .nullish(),
  body: z
    .object({
      content: z.string().optional(),
    })
    .optional(),
});

export const FeishuMergeForwardResponseSchema = z.object({
  code: z.number().optional(),
  msg: z.string().optional(),
  data: z
    .object({
      items: z.array(FeishuMergeForwardItemSchema).optional(),
    })
    .optional(),
});

export const FeishuGeminiGenerateResponseSchema = z.object({
  candidates: z
    .array(
      z.object({
        content: z
          .object({
            parts: z
              .array(
                z.object({
                  text: z.string().optional(),
                }),
              )
              .optional(),
          })
          .optional(),
      }),
    )
    .optional(),
});

export const FeishuUrlVerificationSchema = z.object({
  type: z.literal("url_verification"),
  challenge: z.string(),
  token: z.string().optional(),
});

const FeishuMentionSchema = z.object({
  key: z.string(),
});

export const FeishuMessageBodySchema = z.object({
  message_id: z.string().min(1),
  chat_id: z.string().nullish(),
  chat_type: z.string().nullish(),
  root_id: z.string().nullish(),
  parent_id: z.string().nullish(),
  thread_id: z.string().nullish(),
  message_type: z.string(),
  content: z.string(),
  create_time: z.union([z.string(), z.number()]).nullish(),
  mentions: z.array(FeishuMentionSchema).nullish(),
});

export const FeishuSenderSchema = z.object({
  sender_id: z
    .object({
      open_id: z.string().nullish(),
      user_id: z.string().nullish(),
      union_id: z.string().nullish(),
    })
    .nullish(),
});

export const FeishuReceiveMessageEventSchema = z.object({
  header: z.object({
    event_id: z.string().nullish(),
    event_type: z.literal("im.message.receive_v1"),
    token: z.string().nullish(),
  }),
  event: z.object({
    sender: FeishuSenderSchema.nullish(),
    message: FeishuMessageBodySchema,
  }),
});

export const FeishuSdkReceiveMessageDataSchema = z.object({
  event_id: z.string().nullish(),
  event_type: z.string().nullish(),
  sender: FeishuSenderSchema.nullish(),
  message: FeishuMessageBodySchema,
});

export const FeishuCardActionV2Schema = z.object({
  header: z.object({
    event_id: z.string().optional(),
    event_type: z.literal("card.action.trigger"),
    token: z.string().optional(),
  }),
  event: z.object({
    operator: z
      .object({
        open_id: z.string().optional(),
        user_id: z.string().optional(),
      })
      .optional(),
    context: z
      .object({
        open_chat_id: z.string().optional(),
        open_message_id: z.string().optional(),
      })
      .optional(),
    action: z.object({
      value: z.unknown().optional(),
      tag: z.string().optional(),
      option: z.string().optional(),
      behaviors: z.array(z.unknown()).optional(),
    }),
  }),
});

export const FeishuCardActionV1Schema = z.object({
  token: z.string().optional(),
  open_id: z.string().optional(),
  user_id: z.string().optional(),
  open_message_id: z.string().optional(),
  open_chat_id: z.string().optional(),
  action: z.object({
    value: z.unknown(),
    tag: z.string().optional(),
    option: z.string().optional(),
  }),
});

export const FeishuSdkCardActionDataSchema = z.object({
  event_id: z.string().nullish(),
  event_type: z.string().nullish(),
  token: z.string().nullish(),
  operator: z
    .object({
      open_id: z.string().nullish(),
      user_id: z.string().nullish(),
    })
    .nullish(),
  context: z
    .object({
      open_chat_id: z.string().nullish(),
      open_message_id: z.string().nullish(),
    })
    .nullish(),
  open_id: z.string().nullish(),
  user_id: z.string().nullish(),
  open_chat_id: z.string().nullish(),
  open_message_id: z.string().nullish(),
  action: z.object({
    value: z.unknown().optional(),
    tag: z.string().nullish(),
    option: z.string().nullish(),
    behaviors: z.array(z.unknown()).nullish(),
  }),
});
