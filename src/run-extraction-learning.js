import 'dotenv/config';
import { close } from './db.js';
import { runExtractionLearning } from './extraction-learning.js';

try {
  const result = await runExtractionLearning('manual');
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error('Extraction learning failed:', error.message);
  process.exitCode = 1;
} finally {
  await close();
}
