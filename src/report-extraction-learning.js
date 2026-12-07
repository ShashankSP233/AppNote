import 'dotenv/config';
import { close } from './db.js';
import { getLatestExtractionLearningReport } from './extraction-learning.js';

try {
  const report = await getLatestExtractionLearningReport();
  if (!report) {
    console.log('No learning report has been generated yet. Run npm run extraction:learn or wait for the monthly run.');
  } else {
    console.log(JSON.stringify(report, null, 2));
  }
} catch (error) {
  console.error('Could not read the extraction learning report:', error.message);
  process.exitCode = 1;
} finally {
  await close();
}
