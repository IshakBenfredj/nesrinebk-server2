const cron = require("cron");
const https = require("https");
const http = require("http");

const job = new cron.CronJob("*/14 * * * *", function () {
  const apiUrl = process.env.API_URL;
  if (!apiUrl) {
    return;
  }

  try {
    const parsedUrl = new URL(apiUrl);
    const client = parsedUrl.protocol === "http:" ? http : https;

    const req = client.get(
      parsedUrl,
      {
        headers: {
          "x-custom-header": "nesrinebk",
        },
      },
      (res) => {
        if (res.statusCode >= 200 && res.statusCode < 400) {
          console.log("Keep-alive GET request succeeded:", res.statusCode);
        } else {
          console.log("Keep-alive GET request returned:", res.statusCode);
        }
        res.resume();
      }
    );

    req.on("error", (e) => console.error("Error while sending keep-alive request:", e.message));
  } catch (err) {
    console.error("Invalid API_URL in cron job:", err.message);
  }
});

module.exports = job;
