import json,shutil,subprocess,sys,tempfile,unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'app'))
from merge_timeline import analyze_timeline
from merge_plan import build_merge_plan
import upload_to_youtube as pipeline


def streams(video_start=0,audio_start=0,video_duration=1,audio_duration=1):
    return [dict(codec_type='video',codec_name='h264',width=160,height=90,pix_fmt='yuv420p',
                 r_frame_rate='30/1',time_base='1/15360',duration=str(video_duration),start_time=str(video_start),nb_frames='30'),
            dict(codec_type='audio',codec_name='aac',profile='LC',sample_rate='44100',channels=1,
                 start_time=str(audio_start),duration=str(audio_duration),time_base='1/44100')]


class TimelineRepairTests(unittest.TestCase):
    def test_reordering_delays_determine_when_copies_are_safe(self):
        def actions(delays):
            signatures = [streams() for _ in delays]
            for signature, delay in zip(signatures, delays):
                signature[0]['has_b_frames'] = delay
            plan = build_merge_plan([Path(str(i)) for i in range(len(delays))], signatures)
            return [e['action'] for e in plan['episodes']]

        self.assertEqual(actions([2, 2]), ['copy', 'copy'])
        self.assertEqual(actions([0, 1]), ['transcode', 'transcode'])
        self.assertEqual(actions([2, 1, 2]), ['transcode'] * 3)

    def test_delayed_copy_is_reencoded_alongside_zero_delay_encoder(self):
        for delay in (None, 1, 2):
            copy, extended = streams(), streams(audio_duration=1.02)
            copy[0]['has_b_frames'] = delay
            extended[0]['timeline_repair'] = analyze_timeline(extended, [i/30 for i in range(30)])
            plan = build_merge_plan([Path('a'), Path('b')], [copy, extended])
            self.assertEqual(plan['counts'], {'transcode': 2})

    def test_hardware_failure_keeps_cpu_fallback_at_zero_delay(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            path = root / 'episode.mp4'
            path.write_bytes(b'input')
            source = streams(audio_duration=1.02)
            source[0]['timeline_repair'] = analyze_timeline(source, [i/30 for i in range(30)])
            plan = build_merge_plan([path], [source])
            hardware = ('h264_qsv', 'Quick Sync', ['-c:v', 'h264_qsv'])
            with patch.object(pipeline, '_normalize_for_merge', side_effect=[SystemExit('encoder failed'), None]) as encode:
                pipeline._prepare_merge_episodes([path], plan, root, False, encoder_override=hardware)
            self.assertEqual(encode.call_count, 2)
            for call in encode.call_args_list:
                self.assertEqual(call.args[5][-2:], ['-bf', '0'])

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'requires media tools')
    def test_zero_delay_copy_between_two_extended_episodes(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            sources = []
            for index, duration in enumerate(('1.02', '1', '1.02'), 20):
                path = root / f'{index}.mp4'
                subprocess.run([
                    'ffmpeg', '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=s=160x90:r=30:d=1',
                    '-f', 'lavfi', '-i', f'sine=duration={duration}', '-c:v', 'libx264', '-bf', '0',
                    '-threads', '1', '-c:a', 'aac', str(path),
                ], check=True, capture_output=True)
                sources.append(path)
            output = root / 'merged.mp4'
            with patch.object(pipeline, '_select_merge_encoder', return_value=pipeline.CPU_ENCODER):
                pipeline._merge_videos_once(sources, output, root)
            plan = json.loads(next(root.glob('merge/*/merge_plan.json')).read_text('utf-8'))
            self.assertEqual([e['action'] for e in plan['episodes']], ['transcode', 'copy', 'transcode'])
            stream = pipeline._video_signature(pipeline._probe_stream_signature(output))
            self.assertEqual(stream['has_b_frames'], 0)
            self.assertEqual(int(stream['nb_frames']), 92)

    def test_audio_tail_extends_picture_instead_of_cutting_audio(self):
        timeline=analyze_timeline(streams(audio_duration=1.95),[i/30 for i in range(30)])
        self.assertTrue(timeline['reencode_video'])
        self.assertEqual(timeline['output_frames'],59)
        self.assertGreaterEqual(timeline['duration_seconds'],1.95)

    def test_preserves_relative_audio_and_picture_start(self):
        timeline=analyze_timeline(streams(video_start=.053,audio_duration=1.05),[.053+i/30 for i in range(30)])
        self.assertAlmostEqual(timeline['video_delay_seconds'],.053)
        self.assertEqual(timeline['audio_delay_seconds'],0)
        self.assertGreaterEqual(timeline['duration_seconds'],1.053)

    def test_b_frame_packet_reordering_is_not_a_broken_timeline(self):
        points=[0,2/30,1/30]+[i/30 for i in range(3,30)]
        self.assertFalse(analyze_timeline(streams(),points)['irregular_frame_timestamps'])

    def test_tail_frame_beyond_declared_duration_is_preserved(self):
        points=[i/30 for i in range(29)]+[1.0]
        timeline=analyze_timeline(streams(),points)
        self.assertTrue(timeline['irregular_frame_timestamps'])
        self.assertEqual(timeline['output_frames'],31)

    def test_common_timestamp_offset_can_be_remuxed_without_video_encoding(self):
        signature=streams(video_start=.1,audio_start=.1)
        timeline=analyze_timeline(signature,[.1+i/30 for i in range(30)])
        self.assertFalse(timeline['reencode_video'])
        signature[0]['timeline_repair']=timeline
        plan=build_merge_plan([Path('sample.mp4')],[signature])
        self.assertEqual(plan['episodes'][0]['action'],'audio')
        self.assertTrue(plan['episodes'][0]['timeline_repair'])

    def test_duplicate_or_nonfinite_timestamps_stop_repair(self):
        for points in ([0,0], [0,float('nan')]):
            with self.assertRaises(ValueError):analyze_timeline(streams(),points)

    def test_mixed_frame_rates_use_the_target_grid_for_repair_counts(self):
        major=streams()
        minor=streams()
        minor[0].update(r_frame_rate='24/1',nb_frames='24')
        minor[0]['timeline_repair']=analyze_timeline(minor,[i/24 for i in range(24)])
        plan=build_merge_plan([Path('a'),Path('b'),Path('c')],[major,major,minor])
        repair=plan['episodes'][2]['timeline_repair']
        self.assertEqual(repair['output_frames'],30)
        self.assertEqual(repair['duration_seconds'],1)
        self.assertEqual(plan['episodes'][2]['action'],'transcode')

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'),'requires media tools')
    def test_real_merge_preserves_tone_after_source_video_ends(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);source=root/'episode.mp4'
            subprocess.run(['ffmpeg','-nostdin','-v','error','-y','-f','lavfi','-i','color=c=red:s=160x90:r=30:d=0.4',
                '-f','lavfi','-i','sine=frequency=880:duration=1.25','-c:v','libx264','-bf','2','-threads','1',
                '-c:a','aac',str(source)],check=True,capture_output=True)
            delayed=root/'delayed.mp4'
            subprocess.run(['ffmpeg','-nostdin','-v','error','-y','-f','lavfi','-i','color=c=blue:s=160x90:r=30:d=0.4',
                '-f','lavfi','-i','sine=frequency=440:duration=0.7','-vf','setpts=PTS+0.05/TB',
                '-fps_mode','passthrough','-c:v','libx264','-bf','2','-threads','1','-c:a','aac',str(delayed)],
                check=True,capture_output=True)
            with patch.object(pipeline,'_select_merge_encoder',return_value=pipeline.CPU_ENCODER):
                pipeline.merge_videos([source,delayed],root/'merged.mp4',root/'work')
            signature=pipeline._probe_stream_signature(root/'merged.mp4')
            video=pipeline._video_signature(signature)
            audio=next(s for s in signature if s['codec_type']=='audio')
            self.assertGreaterEqual(float(video['duration']),1.95)
            self.assertEqual(audio['codec_name'],'alac')
            pcm=subprocess.run(['ffmpeg','-nostdin','-v','error','-ss','0.8','-i',str(root/'merged.mp4'),
                '-t','0.3','-map','0:a:0','-f','s16le','-ac','1','-'],capture_output=True,check=True).stdout
            import array
            samples=array.array('h',pcm)
            self.assertGreater(sum(v*v for v in samples)/len(samples),10000)
            frame=subprocess.run(['ffmpeg','-nostdin','-v','error','-ss','1.1','-i',str(root/'merged.mp4'),
                '-frames:v','1','-f','rawvideo','-pix_fmt','rgb24','-'],capture_output=True,check=True).stdout
            self.assertGreater(len(frame),0)
            self.assertGreater(sum(frame[0::3])/len(frame[0::3]),200)
            self.assertLess(sum(frame[1::3])/len(frame[1::3]),20)
            later=subprocess.run(['ffmpeg','-nostdin','-v','error','-ss','1.75','-i',str(root/'merged.mp4'),
                '-t','0.1','-map','0:a:0','-f','s16le','-ac','1','-'],capture_output=True,check=True).stdout
            later_samples=array.array('h',later)
            self.assertGreater(sum(v*v for v in later_samples)/len(later_samples),10000)
            # ALAC is only an intermediate; exercise the existing WAV extraction
            # and final AAC remux path without invoking a separation model.
            pipeline.extract_audio(root/'merged.mp4',root/'audio.wav')
            pipeline.remux_video(root/'merged.mp4',root/'audio.wav',root/'final.mp4')
            final_signature=pipeline._probe_stream_signature(root/'final.mp4')
            final_audio=next(s for s in final_signature if s['codec_type']=='audio')
            self.assertEqual(final_audio['codec_name'],'aac')
            self.assertGreaterEqual(float(final_audio['duration']),1.95)
            self.assertTrue(source.exists())


if __name__=='__main__':unittest.main()
