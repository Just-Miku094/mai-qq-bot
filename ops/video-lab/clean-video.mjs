// Only for an explicitly authorized MP4. Remove container tags and chapters.
// Stream copy preserves what is visible/audible and the encoded bitstreams.
// Neither the input nor the result is spooled. Caller owns and wipes both.
import { mediaStage } from '../../app/src/core/media-budget.js';
import { assertGeometry, boundedScale, VIDEO_PIXELS } from '../../app/src/tools/media-geometry.js';
import { PROBE_BYTES, runMediaProcess } from '../../app/src/tools/media-process.js';

const MiB = 1024 * 1024;
const fail = () => { throw new Error('invalid video'); };
const inputArgs = [
  '-v','error','-protocol_whitelist','pipe','-codec_whitelist','h264,aac',
  '-max_alloc',String(32 * MiB),'-max_pixels',String(VIDEO_PIXELS),'-threads','1',
  '-f','mov','-enable_drefs','0','-use_absolute_path','0','-i','pipe:0'
];

function checkSize(bytes, cap) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 32 || bytes.length > cap
      || bytes.toString('latin1',4,8) !== 'ftyp') fail();
}

function seconds(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > 120) fail();
  return n;
}

async function probe(input, signal) {
  return mediaStage('probe', async () => {
    const { code, stderr, stdout } = await runMediaProcess('/usr/bin/ffprobe', [
      '-count_packets','-show_entries',
      'stream=codec_type,codec_name,width,height,duration,sample_aspect_ratio,nb_read_packets,nb_frames:stream_disposition=attached_pic:stream_side_data=rotation:format=duration',
      '-of','json', ...inputArgs
    ], signal, { input, maxStdout:PROBE_BYTES, timeout:2500, diagnostic:true });
    if (code !== 0 || stderr) fail();
    const { streams, format } = JSON.parse(stdout.toString('utf8'));
    if (!Array.isArray(streams) || streams.length < 1 || streams.length > 2) fail();
    const video = streams.find(s => s.codec_type === 'video');
    const audio = streams.find(s => s.codec_type === 'audio');
    if (video?.codec_name !== 'h264' || video.disposition?.attached_pic !== 0
        || (streams.length === 2 && audio?.codec_name !== 'aac')) fail();
    assertGeometry(video.width, video.height, true);
    // On a non-seekable fragmented input, format.duration can cover only
    // the initial fragments. Count to EOF and check each stream separately.
    const duration = Math.max(seconds(format?.duration), ...streams.map(s => seconds(s.duration)));
    if (duration < 1) fail();
    const packets = (s, min) => {
      const n = Number(s.nb_read_packets);
      if (!Number.isSafeInteger(n) || n < min || n > 12000
          || (s.nb_frames != null && Number(s.nb_frames) !== n)) fail();
      return n;
    };
    return {
      duration, width:video.width, height:video.height,
      square:(!video.sample_aspect_ratio || video.sample_aspect_ratio==='1:1')
        && !(video.side_data_list ?? []).some(d => Number(d.rotation)),
      videoPackets:packets(video,2), audioPackets:audio ? packets(audio,1) : 0
    };
  });
}

export async function cleanVideo(bytes, signal, {compact=false}={}) {
  signal?.throwIfAborted();
  checkSize(bytes,5 * MiB);
  const before = await probe(bytes,signal);
  // Optional low-bandwidth pass. Never surprise the on-demand reader with
  // reduced frame rate. Avoid interpolating, upscaling or altering rotation.
  const shrink = compact===true && bytes.length>MiB && before.square
    && Math.min(before.width,before.height)>=64 && before.duration<=60
    && before.videoPackets>=12*before.duration && before.videoPackets<=3600
    && before.width*before.height<=1920*1080;
  // Never silently send a larger file when compact mode cannot meet its ceiling.
  if (compact===true && bytes.length>MiB && !shrink) fail();
  const codec = shrink ? [
    '-vf',boundedScale(512,512).replace(',setsar=1',':flags=area,setsar=1,fps=12'),
    '-c:v','libx264','-threads','1','-preset','veryfast','-crf','22',
    '-pix_fmt','yuv420p','-g','36','-bf','0','-c:a','copy'
  ] : ['-c','copy'];
  const { code, stderr, stdout:buffer } = await mediaStage('transcode', () =>
    runMediaProcess('/usr/bin/ffmpeg', [
      '-nostdin','-hide_banner','-xerror','-filter_threads','1', ...inputArgs,
      '-map','0:v:0','-map','0:a:0?','-sn','-dn',...codec,
      '-map_metadata','-1','-map_metadata:s','-1','-map_chapters','-1','-fflags','+bitexact',
      '-movflags','+frag_keyframe+empty_moov+default_base_moof','-f','mp4','pipe:1'
    ], signal, { input:bytes, maxStdout:6 * MiB, timeout:4500, diagnostic:true }));
  try {
    if (code !== 0 || stderr) fail();
    checkSize(buffer,6 * MiB);
    if (compact===true && buffer.length>MiB) fail();
    const after = await probe(buffer,signal);
    signal?.throwIfAborted();
    if (before.audioPackets !== after.audioPackets || Math.abs(before.duration-after.duration) > (shrink?0.25:1)) fail();
    if (shrink) {
      if (after.width>512 || after.height>512 || Math.abs(after.videoPackets-12*before.duration)>4
          || buffer.length >= bytes.length) fail();
    } else if (['videoPackets','width','height'].some(k=>before[k]!==after[k])) fail();
    return { buffer, duration:after.duration, audio:after.audioPackets > 0, ...(shrink?{compact:true}:{}) };
  } catch (error) {
    buffer.fill(0);
    throw error;
  }
}
