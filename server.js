import express from 'express';
import cors from 'cors';
import 'dotenv/config';
import { DLMClient, GetLifecyclePoliciesCommand } from "@aws-sdk/client-dlm";
import { EC2Client, DescribeSnapshotsCommand } from "@aws-sdk/client-ec2";

const app = express();
app.use(cors());
app.use(express.json());

const config = {
    region: process.env.AWS_REGION,
    credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    }
};

const dlmClient = new DLMClient(config);
const ec2Client = new EC2Client(config);

// Webhook endpoint to instantly receive live triggers from AWS EventBridge
// (Optional: Configure an EventBridge Rule to HTTP API Destination pointing here)
let liveTriggerCache = [];
app.post('/api/aws-webhook', (req, res) => {
    const event = req.body;
    if (event['detail-type'] === 'DLM Policy State Change' || event.source === 'aws.dlm') {
        liveTriggerCache.unshift({
            eventId: event.id,
            policyId: event.detail['policy-id'],
            status: 'ONGOING/TRIGGERED',
            timestamp: event.time
        });
        // Keep cache clean
        if (liveTriggerCache.length > 50) liveTriggerCache.pop();
    }
    res.sendStatus(200);
});

app.get('/api/backup-summary', async (req, res) => {
    try {
        const dlmData = await dlmClient.send(new GetLifecyclePoliciesCommand({}));
        const policies = dlmData.Policies || [];

        // Fetch snapshots
        const snapshotData = await ec2Client.send(new DescribeSnapshotsCommand({
            OwnerIds: ['self'],
            Filters: [{ Name: 'tag-key', Values: ['aws:dlm:lifecycle-policy-id'] }]
        }));
        
        const snapshots = snapshotData.Snapshots || [];

        const ongoingBackups = [];
        const completedBackups = [];
        const ruleDistribution = {};

        snapshots.forEach(snap => {
            const tags = snap.Tags || [];
            const policyIdTag = tags.find(t => t.Key === 'aws:dlm:lifecycle-policy-id');
            const ruleNameTag = tags.find(t => t.Key === 'aws:dlm:lifecycle-rule-name');
            
            const parsedSnap = {
                snapshotId: snap.SnapshotId,
                volumeId: snap.VolumeId,
                startTime: snap.StartTime,
                state: snap.State, // 'pending' or 'completed'
                progress: snap.Progress || '0%',
                policyId: policyIdTag ? policyIdTag.Value : 'Unknown',
                ruleName: ruleNameTag ? ruleNameTag.Value : 'Default/Unknown'
            };

            // Separate Ongoing/Live vs Completed
            if (snap.State === 'pending') {
                ongoingBackups.push(parsedSnap);
            } else {
                completedBackups.push(parsedSnap);
                const key = `${parsedSnap.policyId} (${parsedSnap.ruleName})`;
                ruleDistribution[key] = (ruleDistribution[key] || 0) + 1;
            }
        });

        res.json({
            activePoliciesCount: policies.length,
            ruleDistribution, 
            ongoing: ongoingBackups, // Status: Pending in AWS right now
            recentLiveTriggers: liveTriggerCache, // Real-time webhook events
            completed: completedBackups.slice(0, 100) // Last 100 snapshots
        });

    } catch (error) {
        console.error("Error communicating with AWS:", error);
        res.status(500).json({ error: error.message });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Dashboard running on http://localhost:${PORT}`));