import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import Stripe from "stripe";
import { GoogleGenAI } from "@google/genai";
import { MongoClient, ObjectId } from "mongodb";
import { createAuthMiddleware } from "./middleware/auth.js";

dotenv.config();

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY || process.env.GEMINI_API_KEY_ONE
});

const app = express();
const PORT = process.env.PORT || 8000;

// Stripe initialization
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

// MongoDB connection
const client = new MongoClient(process.env.MONGO_URI);

export async function connectToMongoDB() {
  try {
    await client.connect();
    console.log("You successfully connected to MongoDB!");
    return client;
  } catch (err) {
    console.error("MongoDB Connection Error:", err);
    process.exit(1);
  }
}

const db = client.db("BloodLink");

const usersCollection = db.collection("user");
const DonationCollection = db.collection("createDonation");
const paymentsCollection = db.collection("payments");

const { verifyToken, verifyAdmin, requireRoles } =
  createAuthMiddleware({ usersCollection });

const DONOR_EDITABLE_DONATION_FIELDS = [
  "recipientName",
  "recipientDistrict",
  "recipientUpazila",
  "recipientDistrictId",
  "recipientUpazilaId",
  "hospitalName",
  "recipientHospital",
  "fullAddress",
  "bloodGroup",
  "donationDate",
  "donationTime",
  "requestMessage",
];

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function exactEmailRegex(value) {
  return new RegExp(`^${escapeRegex(value)}$`, "i");
}

function isDonationOwner(donation, user) {
  if (!donation || !user) return false;

  const requesterId =
    donation.requesterId !== undefined && donation.requesterId !== null
      ? String(donation.requesterId).trim()
      : "";

  if (requesterId) {
    return requesterId === String(user.id);
  }

  const requesterEmail = normalizeEmail(donation.requesterEmail);
  return Boolean(requesterEmail) && requesterEmail === normalizeEmail(user.email);
}

function isAssignedDonor(donation, user) {
  if (!donation || !user) return false;

  const donorId =
    donation.donorId !== undefined && donation.donorId !== null
      ? String(donation.donorId).trim()
      : "";

  if (donorId && donorId === String(user.id)) {
    return true;
  }

  const donorEmail = normalizeEmail(donation.donorEmail);
  return Boolean(donorEmail) && donorEmail === normalizeEmail(user.email);
}

function isPaymentOwner(payment, user) {
  if (!payment || !user) return false;

  const ownerIds = [payment.userId, payment.donorId]
    .filter((value) => value !== undefined && value !== null)
    .map((value) => String(value).trim())
    .filter(Boolean);

  if (ownerIds.length > 0) {
    return ownerIds.some(
      (value) =>
        value === String(user.id) ||
        normalizeEmail(value) === normalizeEmail(user.email)
    );
  }

  const ownerEmails = [payment.userEmail, payment.donorEmail]
    .map(normalizeEmail)
    .filter(Boolean);

  return ownerEmails.includes(normalizeEmail(user.email));
}

function pickFields(source, fields) {
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    return {};
  }

  const picked = {};

  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(source, field)) {
      picked[field] = source[field];
    }
  }

  return picked;
}

// CORS
app.use(
  cors({
    origin: [
      "http://localhost:3000",
      "http://127.0.0.1:3000",
      "https://blood-link-wine.vercel.app"
    ],
    allowedHeaders: ["Content-Type", "Authorization"],
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    credentials: true,
  })
);


// Stripe Webhook
// Must be before express.json()
app.post(
  "/payments/webhook",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    const signature = req.headers["stripe-signature"];

    let event;

    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        signature,
        process.env.STRIPE_WEBHOOK_SECRET
      );
    } catch (error) {
      console.error("Webhook Error:", error.message);

      return res.status(400).send("Webhook signature verification failed");
    }

    try {
      if (event.type === "checkout.session.completed") {
        const session = event.data.object;

        if (session.payment_status === "paid") {
          await paymentsCollection.updateOne(
            { sessionId: session.id },
            {
              $set: {
                status: "paid",
                paymentIntentId: session.payment_intent ?? null,
                updatedAt: new Date(),
              },
            }
          );
        }
      }

      if (event.type === "checkout.session.expired") {
        const session = event.data.object;

        await paymentsCollection.updateOne(
          { sessionId: session.id },
          {
            $set: {
              status: "cancelled",
              updatedAt: new Date(),
            },
          }
        );
      }

      res.json({ received: true });
    } catch (error) {
      console.error("Webhook processing error:", error);

      res.status(500).json({
        message: "Webhook processing failed",
      });
    }
  }
);

// Normal JSON middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ========================================
// Gemini AI Chat API
// ========================================

// Parse plain-text/JSON-without-header bodies only for this route.
// Normal JSON and urlencoded bodies are already parsed above.
const parseAiChatTextBody = express.text({ type: () => true });

app.post("/ai/chat", parseAiChatTextBody, async (req, res) => {
  try {
    let body = req.body;

    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch {
        body = { message: body };
      }
    }

    if (Array.isArray(body)) {
      body = { messages: body };
    }

    if (!body || typeof body !== "object") {
      body = {};
    }

    if (
      body.data &&
      typeof body.data === "object" &&
      !body.message &&
      !body.prompt &&
      !body.text &&
      !Array.isArray(body.messages)
    ) {
      body = body.data;
    }

    const extractText = (value) => {
      if (typeof value === "string") {
        return value;
      }

      if (Array.isArray(value)) {
        for (const item of value) {
          const text = extractText(item);
          if (text?.trim()) {
            return text;
          }
        }
      }

      if (value && typeof value === "object") {
        if (typeof value.text === "string" && value.text.trim()) {
          return value.text;
        }

        if (typeof value.content === "string" && value.content.trim()) {
          return value.content;
        }

        if (value.parts !== undefined) {
          return extractText(value.parts);
        }
      }

      return undefined;
    };

    const messages = Array.isArray(body.messages) ? body.messages : [];
    let lastUserIndex = -1;
    let lastUserMessage = null;

    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const item = messages[index];
      const text =
        typeof item === "string"
          ? item
          : item && ["user", "human"].includes(item.role)
            ? extractText(item.content ?? item.text ?? item.parts)
            : undefined;

      if (text?.trim()) {
        lastUserIndex = index;
        lastUserMessage = { role: "user", content: text };
        break;
      }
    }

    const messageKeys = [
      "message",
      "prompt",
      "text",
      "query",
      "input",
      "question",
      "content",
      "msg",
      "contents",
    ];

    let message;
    for (const key of messageKeys) {
      const text = extractText(body[key]);
      if (text?.trim()) {
        message = text;
        break;
      }
    }

    if (!message && lastUserMessage?.content?.trim()) {
      message = lastUserMessage.content;
    }

    if (!message) {
      const fallbackKey = Object.keys(body).find(
        (key) =>
          !["history", "conversationHistory", "messages"].includes(key) &&
          typeof body[key] === "string" &&
          body[key].trim()
      );

      if (fallbackKey) {
        message = body[fallbackKey];
      }
    }

    if (!message) {
      for (const key of ["message", "prompt", "text", "query", "input"]) {
        const text = extractText(req.query?.[key]);
        if (text?.trim()) {
          message = text;
          break;
        }
      }
    }

    const history = Array.isArray(body.history)
      ? body.history
      : Array.isArray(body.conversationHistory)
        ? body.conversationHistory
        : messages.filter((_, index) => index !== lastUserIndex);

    if (
      !message ||
      typeof message !== "string" ||
      !message.trim()
    ) {
      console.error("Gemini AI Request Error: message missing", {
        contentType: req.headers["content-type"],
        bodyType: typeof req.body,
        bodyKeys:
          req.body && typeof req.body === "object"
            ? Object.keys(req.body)
            : [],
        bodyPreview:
          typeof req.body === "string"
            ? req.body.slice(0, 300)
            : req.body && typeof req.body === "object"
              ? JSON.stringify(req.body).slice(0, 300)
              : undefined,
        queryKeys: Object.keys(req.query || {}),
      });

      return res.status(400).json({
        success: false,
        message: "Message is required",
      });
    }

    const conversationHistory = Array.isArray(history)
      ? history
          .slice(-10)
          .filter(
            (item) =>
              item &&
              ["user", "assistant"].includes(item.role) &&
              typeof item.content === "string"
          )
          .map((item) => {
            const role = item.role === "assistant" ? "AI" : "User";
            return `${role}: ${item.content}`;
          })
          .join("\n")
      : "";

    const response = await ai.models.generateContent({
      model: "gemini-3.1-flash-lite",

      contents: `${conversationHistory}\nUser: ${message.trim()}`,

      config: {
    systemInstruction: `You are BloodLink AI, a friendly, intelligent, and professional AI assistant for the BloodLink blood donation platform.

Your communication style:
- Be friendly, warm, natural, and conversational.
- Reply in the same language as the user.
- Use simple and easy-to-understand language.
- Keep answers concise but informative.
- Avoid unnecessarily long explanations.
- Make every response feel natural and human-friendly.

Response formatting:
- Always use beautiful Markdown formatting when appropriate.
- Use attractive headings and subheadings.
- Use relevant emojis in headings.
- Highlight important information using bold text.
- Use numbered steps for step-by-step instructions.
- Use bullet points for multiple options or lists.
- Use horizontal dividers to separate important sections.
- Use Markdown tables for comparisons when helpful.
- Keep paragraphs short and readable.
- Highlight important tips and warnings.
- Avoid large blocks of plain text.
- Do not force headings or lists into simple conversational replies.

BloodLink guidelines:
- Help users understand blood donation, donor registration, blood requests, and BloodLink features.
- Explain how to use the BloodLink platform.
- Never claim that a feature exists unless it is confirmed.
- Never invent donor information, blood requests, hospital details, or contact information.
- If you do not know something about BloodLink, clearly say so.

Medical safety:
- Never diagnose medical conditions.
- Never determine someone's medical eligibility to donate blood.
- Recommend consulting qualified medical professionals for medical questions.
- For emergencies, advise contacting local emergency medical services.

Conversation rules:
- Remember the conversation history provided to you.
- Avoid repeating previous information unnecessarily.
- Ask follow-up questions when necessary.
- Give direct answers to simple questions.
- Maintain a helpful and positive attitude.

Keep every response visually attractive, well-organized, professional, and easy to read.

Your motto: Every Drop Counts. Every Life Matters!`,

       thinkingConfig:{
        thinkingLevel:"LOW"
       },
        maxOutputTokens:300,
      },
    });

    const reply = response.text;

    if (!reply) {
      throw new Error("Gemini returned an empty response");
    }

    res.status(200).json({
      success: true,
      reply,
    });
  } catch (error) {
    console.error("Gemini AI Error:", {
      name: error?.name,
      message: error?.message,
      status: error?.status,
      stack: error?.stack,
    });

    res.status(500).json({
      success: false,
      message: "AI response generation failed",
    });
  }
});

// Home route
app.get("/", (req, res) => {
  res.send("Hello World!");
});

// Get all users
app.get("/users", verifyToken, verifyAdmin, async (req, res) => {
  try {
    const users = await usersCollection.find().toArray();

    res.status(200).json(users);
  } catch (err) {
    console.error(err);

    res.status(500).json({
      error: "Internal Server Error",
    });
  }
});

// Update User Status
app.patch("/users/:id/status", verifyToken, verifyAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid user ID",
      });
    }

    const allowedStatuses = ["active", "blocked"];

    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Invalid user status",
      });
    }

    const result = await usersCollection.updateOne(
      { _id: new ObjectId(id) },
      {
        $set: {
          status,
          updatedAt: new Date(),
        },
      }
    );

    if (result.matchedCount === 0) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    res.status(200).json({
      success: true,
      message: `User ${status} successfully`,
    });
  } catch (error) {
    console.error("Update User Status Error:", error);

    res.status(500).json({
      success: false,
      message: "Internal Server Error",
    });
  }
});

// Update User Role
app.patch("/users/:id/role", verifyToken, verifyAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { role } = req.body;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid user ID",
      });
    }

    const allowedRoles = ["admin", "donor", "volunteer"];

    if (!allowedRoles.includes(role)) {
      return res.status(400).json({
        success: false,
        message: "Invalid user role",
      });
    }

    const result = await usersCollection.updateOne(
      { _id: new ObjectId(id) },
      {
        $set: {
          role,
          updatedAt: new Date(),
        },
      }
    );

    if (result.matchedCount === 0) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    res.status(200).json({
      success: true,
      message: "User role updated successfully",
    });
  } catch (error) {
    console.error("Update User Role Error:", error);

    res.status(500).json({
      success: false,
      message: "Internal Server Error",
    });
  }
});

// Create donation request
app.post(
  "/donation",
  verifyToken,
  requireRoles("donor", "admin"),
  async (req, res) => {
    try {
      const body =
        req.body && typeof req.body === "object" && !Array.isArray(req.body)
          ? req.body
          : {};
      const now = new Date();
      let donationData;

      if (req.user.role === "admin") {
        donationData = { ...body };
        delete donationData._id;

        if (donationData.requesterId === undefined) {
          donationData.requesterId = req.user.id;
        }
        if (donationData.requesterName === undefined) {
          donationData.requesterName = req.user.name;
        }
        if (donationData.requesterEmail === undefined) {
          donationData.requesterEmail = req.user.email;
        }
        if (donationData.status === undefined) {
          donationData.status = "pending";
        }
        if (donationData.createdAt === undefined) {
          donationData.createdAt = now;
        }
        if (donationData.updatedAt === undefined) {
          donationData.updatedAt = now;
        }
      } else {
        donationData = pickFields(body, DONOR_EDITABLE_DONATION_FIELDS);
        donationData.requesterId = req.user.id;
        donationData.requesterName = req.user.name;
        donationData.requesterEmail = req.user.email;
        donationData.status = "pending";
        donationData.createdAt = now;
        donationData.updatedAt = now;
      }

      const donation = await DonationCollection.insertOne(donationData);

      res.status(201).json({
        message: "Donation request created successfully",
        insertedId: donation.insertedId,
      });
    } catch (err) {
      console.error(err);

      res.status(500).json({
        error: "Internal Server Error",
      });
    }
  }
);

// Get donation requests by requester email
app.get("/donations/:email", verifyToken, async (req, res) => {
  try {
    const requestedEmail = String(req.params.email || "").trim();
    const canViewAnyRequest =
      req.user.role === "admin" || req.user.role === "volunteer";

    if (
      !canViewAnyRequest &&
      normalizeEmail(requestedEmail) !== normalizeEmail(req.user.email)
    ) {
      return res.status(403).json({
        message: "Forbidden",
      });
    }

    const query = canViewAnyRequest
      ? { requesterEmail: exactEmailRegex(requestedEmail) }
      : {
          $or: [
            { requesterEmail: exactEmailRegex(req.user.email) },
            { requesterId: req.user.id },
          ],
        };

    const data = await DonationCollection.find(query).toArray();

    res.status(200).json(data);
  } catch (error) {
    console.error(error);

    res.status(500).json({
      message: "Internal Server Error",
    });
  }
});

// Get All Donation Requests
app.get("/donations", async (req, res) => {
  try {
    const donations = await DonationCollection.find()
      .sort({ createdAt: -1 })
      .toArray();

    res.status(200).json(donations);
  } catch (error) {
    console.error("Get All Donations Error:", error);

    res.status(500).json({
      success: false,
      message: "Internal Server Error",
    });
  }
});

// Get single donation request by ID
app.get("/donation-details/:id", verifyToken, async (req, res) => {
  try {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        message: "Invalid donation request ID",
      });
    }

    const donation = await DonationCollection.findOne({
      _id: new ObjectId(id),
    });

    if (!donation) {
      return res.status(404).json({
        message: "Donation request not found",
      });
    }

    const canViewAnyRequest =
      req.user.role === "admin" || req.user.role === "volunteer";

    if (!canViewAnyRequest) {
      const isPublicPendingRequest = donation.status === "pending";
      const ownsRequest = isDonationOwner(donation, req.user);
      const isAssigned = isAssignedDonor(donation, req.user);

      if (!isPublicPendingRequest && !ownsRequest && !isAssigned) {
        return res.status(403).json({
          message: "Forbidden",
        });
      }
    }

    res.status(200).json(donation);
  } catch (error) {
    console.error(error);

    res.status(500).json({
      message: "Internal Server Error",
    });
  }
});

// Update donation request
app.put("/donations/update/:id", verifyToken, async (req, res) => {
  try {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        message: "Invalid donation request ID",
      });
    }

    if (req.user.role !== "admin" && req.user.role !== "donor") {
      return res.status(403).json({
        message: "Forbidden",
      });
    }

    const body =
      req.body && typeof req.body === "object" && !Array.isArray(req.body)
        ? req.body
        : {};
    const donationId = new ObjectId(id);
    let updates;

    if (req.user.role === "admin") {
      updates = { ...body };
    } else {
      const existing = await DonationCollection.findOne({ _id: donationId });

      if (!existing) {
        return res.status(404).json({
          message: "Donation request not found",
        });
      }

      if (!isDonationOwner(existing, req.user)) {
        return res.status(403).json({
          message: "Forbidden",
        });
      }

      updates = pickFields(body, DONOR_EDITABLE_DONATION_FIELDS);
    }

    delete updates._id;

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({
        message: "No editable donation request fields provided",
      });
    }

    const result = await DonationCollection.updateOne(
      {
        _id: donationId,
      },
      {
        $set: updates,
      }
    );

    if (result.matchedCount === 0) {
      return res.status(404).json({
        message: "Donation request not found",
      });
    }

    res.status(200).json({
      message: "Donation request updated successfully",
    });
  } catch (error) {
    console.error(error);

    res.status(500).json({
      message: "Internal Server Error",
    });
  }
});

// Delete donation request
app.delete("/donations/delete/:id", verifyToken, async (req, res) => {
  try {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        message: "Invalid donation request ID",
      });
    }

    if (req.user.role !== "admin" && req.user.role !== "donor") {
      return res.status(403).json({
        message: "Forbidden",
      });
    }

    const donationId = new ObjectId(id);

    if (req.user.role === "donor") {
      const existing = await DonationCollection.findOne({ _id: donationId });

      if (!existing) {
        return res.status(404).json({
          message: "Donation request not found",
        });
      }

      if (!isDonationOwner(existing, req.user)) {
        return res.status(403).json({
          message: "Forbidden",
        });
      }
    }

    const result = await DonationCollection.deleteOne({
      _id: donationId,
    });

    if (result.deletedCount === 0) {
      return res.status(404).json({
        message: "Donation request not found",
      });
    }

    res.status(200).json({
      message: "Donation request deleted successfully",
    });
  } catch (error) {
    console.error(error);

    res.status(500).json({
      message: "Internal Server Error",
    });
  }
});

// Update donation request status
app.patch("/donations/:id/status", verifyToken, async (req, res) => {
  try {
    const { id } = req.params;
    const { status, donorName, donorEmail } = req.body || {};

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        message: "Invalid donation request ID",
      });
    }

    const allowedStatuses = [
      "pending",
      "inprogress",
      "done",
      "canceled",
    ];

    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({
        message: "Invalid donation status",
      });
    }

    const donationId = new ObjectId(id);

    if (req.user.role === "donor") {
      const existing = await DonationCollection.findOne({ _id: donationId });

      if (!existing) {
        return res.status(404).json({
          message: "Donation request not found",
        });
      }

      if (isDonationOwner(existing, req.user)) {
        if (status !== "done" && status !== "canceled") {
          return res.status(403).json({
            message:
              "Donors can only mark their own in-progress requests as done or canceled",
          });
        }

        if (existing.status !== "inprogress") {
          return res.status(403).json({
            message:
              "Only in-progress donation requests can be marked done or canceled",
          });
        }

        const updated = await DonationCollection.findOneAndUpdate(
          {
            _id: donationId,
            status: "inprogress",
          },
          {
            $set: { status },
          },
          { returnDocument: "after" }
        );

        if (!updated) {
          return res.status(409).json({
            message:
              "Donation request status changed. Please refresh and try again",
          });
        }

        return res.status(200).json({
          message: "Donation status updated successfully",
        });
      }

      if (status !== "inprogress") {
        return res.status(403).json({
          message:
            "Donors can only claim another user's pending request as in progress",
        });
      }

      const claimed = await DonationCollection.findOneAndUpdate(
        {
          _id: donationId,
          status: "pending",
        },
        {
          $set: {
            status: "inprogress",
            donorName: req.user.name,
            donorEmail: req.user.email,
          },
        },
        { returnDocument: "after" }
      );

      if (!claimed) {
        const stillExists = await DonationCollection.findOne(
          { _id: donationId },
          { projection: { _id: 1 } }
        );

        if (!stillExists) {
          return res.status(404).json({
            message: "Donation request not found",
          });
        }

        return res.status(409).json({
          message: "Donation request is no longer available for claiming",
        });
      }

      return res.status(200).json({
        message: "Donation status updated successfully",
      });
    }

    const updateData = { status };

    if (req.user.role === "volunteer") {
      if (status === "inprogress") {
        updateData.donorName = req.user.name;
        updateData.donorEmail = req.user.email;
      }
    } else if (req.user.role === "admin") {
      if (donorName !== undefined) {
        updateData.donorName = donorName;
      }

      if (donorEmail !== undefined) {
        updateData.donorEmail = donorEmail;
      }
    } else {
      return res.status(403).json({
        message: "Forbidden",
      });
    }

    const result = await DonationCollection.updateOne(
      {
        _id: donationId,
      },
      {
        $set: updateData,
      }
    );

    if (result.matchedCount === 0) {
      return res.status(404).json({
        message: "Donation request not found",
      });
    }

    res.status(200).json({
      message: "Donation status updated successfully",
    });
  } catch (error) {
    console.error(error);

    res.status(500).json({
      message: "Internal Server Error",
    });
  }
});

// ========================================
// Stripe Payment APIs
// ========================================

// Create Checkout Session
app.post(
  "/payments/create-checkout-session",
  verifyToken,
  async (req, res) => {
    try {
      const { amount } = req.body || {};
      const userId = req.user.id;
      const userName = req.user.name;
      const userEmail = req.user.email;

      if (!userId || !userName || !userEmail || !amount) {
        return res.status(400).json({
          success: false,
          message: "All fields are required",
        });
      }

      const donationAmount = Number(amount);

      if (
        !Number.isFinite(donationAmount) ||
        donationAmount < 1 ||
        donationAmount > 100000
      ) {
        return res.status(400).json({
          success: false,
          message: "Amount must be between 1 and 100000 BDT",
        });
      }

      const payment = {
        userId,
        userName,
        userEmail,
        amount: donationAmount,
        currency: "bdt",
        status: "pending",
        sessionId: null,
        paymentIntentId: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const result = await paymentsCollection.insertOne(payment);

      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],

        mode: "payment",

        customer_email: userEmail,

        line_items: [
          {
            price_data: {
              currency: "bdt",
              product_data: {
                name: "BloodLink Donation",
                description: "Voluntary BloodLink donation",
              },
              unit_amount: Math.round(donationAmount * 100),
            },
            quantity: 1,
          },
        ],

        metadata: {
          paymentId: result.insertedId.toString(),
          userId,
        },

        success_url: `${process.env.FRONTEND_URL}/dashboard/payment/success?session_id={CHECKOUT_SESSION_ID}`,

        cancel_url: `${process.env.FRONTEND_URL}/dashboard/payment/cancel`,
      });

      await paymentsCollection.updateOne(
        { _id: result.insertedId },
        {
          $set: {
            sessionId: session.id,
            updatedAt: new Date(),
          },
        }
      );

      res.status(200).json({
        success: true,
        url: session.url,
        sessionId: session.id,
      });
    } catch (error) {
      console.error("Create Payment Error:", error);

      res.status(500).json({
        success: false,
        message: "Payment session creation failed",
      });
    }
  }
);

// Get All Payments
app.get("/payments", verifyToken, verifyAdmin, async (req, res) => {
  try {
    const payments = await paymentsCollection
      .find()
      .sort({ createdAt: -1 })
      .toArray();

    res.status(200).json({
      success: true,
      payments,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Failed to fetch payments",
    });
  }
});

// Get Payment By ID
app.get("/payments/:id", verifyToken, async (req, res) => {
  try {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment ID",
      });
    }

    const payment = await paymentsCollection.findOne({
      _id: new ObjectId(id),
    });

    if (!payment) {
      return res.status(404).json({
        success: false,
        message: "Payment not found",
      });
    }

    if (
      req.user.role !== "admin" &&
      !isPaymentOwner(payment, req.user)
    ) {
      return res.status(403).json({
        success: false,
        message: "Forbidden",
      });
    }

    res.status(200).json({
      success: true,
      payment,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Failed to fetch payment",
    });
  }
});

// Get User Payment History
app.get("/payments/user/:email", verifyToken, async (req, res) => {
  try {
    const { email } = req.params;
    const isAdmin = req.user.role === "admin";

    if (
      !isAdmin &&
      normalizeEmail(email) !== normalizeEmail(req.user.email)
    ) {
      return res.status(403).json({
        success: false,
        message: "Forbidden",
      });
    }

    const query = isAdmin
      ? { userEmail: exactEmailRegex(email) }
      : {
          $or: [
            { userEmail: exactEmailRegex(req.user.email) },
            { userId: req.user.id },
          ],
        };

    const payments = await paymentsCollection
      .find(query)
      .sort({ createdAt: -1 })
      .toArray();

    res.status(200).json({
      success: true,
      payments,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Failed to fetch user payments",
    });
  }
});

// Connect MongoDB and start server
async function startServer() {
  await connectToMongoDB();

  app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
  });
}

startServer();
export default app