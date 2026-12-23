import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { MongoClient, ObjectId } from "mongodb";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 8000;

app.use(
  cors({
    origin: [
      "http://localhost:3000",
      "http://127.0.0.1:3000",
    ],
    credentials: true,
  })
);

app.use(express.json());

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

// Home route
app.get("/", (req, res) => {
  res.send("Hello World!");
});

// Get all users
app.get("/users", async (req, res) => {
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
app.patch("/users/:id/status", async (req, res) => {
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
app.patch("/users/:id/role", async (req, res) => {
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
app.post("/donation", async (req, res) => {
  try {
    const data = req.body;

    const donation = await DonationCollection.insertOne(data);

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
});

// Get donation requests by requester email
app.get("/donations/:email", async (req, res) => {
  try {
    const email = req.params.email;

    const query = {
      requesterEmail: email,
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
app.get("/donation-details/:id", async (req, res) => {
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

    res.status(200).json(donation);
  } catch (error) {
    console.error(error);

    res.status(500).json({
      message: "Internal Server Error",
    });
  }
});

// Update donation request
app.put("/donations/update/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const updatedData = req.body;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        message: "Invalid donation request ID",
      });
    }

    delete updatedData._id;

    const result = await DonationCollection.updateOne(
      {
        _id: new ObjectId(id),
      },
      {
        $set: updatedData,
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
app.delete("/donations/delete/:id", async (req, res) => {
  try {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        message: "Invalid donation request ID",
      });
    }

    const result = await DonationCollection.deleteOne({
      _id: new ObjectId(id),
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
app.patch("/donations/:id/status", async (req, res) => {
  try {
    const { id } = req.params;
    const { status, donorName, donorEmail } = req.body;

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

    const updateData = {
      status,
    };

    if (donorName !== undefined) {
      updateData.donorName = donorName;
    }

    if (donorEmail !== undefined) {
      updateData.donorEmail = donorEmail;
    }

    const result = await DonationCollection.updateOne(
      {
        _id: new ObjectId(id),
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

// Connect MongoDB and start server
async function startServer() {
  await connectToMongoDB();

  app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
  });
}

startServer();
